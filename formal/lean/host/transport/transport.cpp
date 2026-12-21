// One Asio loop, on the Lean caller's thread. No native threads call Lean.
#include <boost/asio.hpp>
#include <boost/beast.hpp>
#include <lean/lean.h>

#include <chrono>
#include <csignal>
#include <cstring>
#include <memory>
#include <set>
#include <string>

namespace {
namespace net = boost::asio;
namespace beast = boost::beast;
namespace http = beast::http;
namespace ws = beast::websocket;
using tcp = net::ip::tcp;
using Error = boost::system::error_code;
using Field = http::field;
using View = beast::string_view;
using namespace std::chrono_literals;

constexpr size_t inputLimit = 16384, outputLimit = 131072, connections = 8;
constexpr char protocol[] = "reprise.v1.view1";
enum Event { listening, authenticate, post, opened, message, next, heartbeat, closed, pollPost };
struct Reply {
    uint32_t code;
    std::string body;
};

struct Peer;
struct Server {
    Server(lean_object *callback, std::string origin, std::chrono::milliseconds interval)
        : callback(callback), origin(std::move(origin)), interval(interval) {}

    lean_object *callback; // borrowed until run() returns
    std::string origin;
    std::chrono::milliseconds interval;
    net::io_context loop{1};
    net::signal_set signals{loop, SIGINT, SIGTERM};
    tcp::acceptor listener{loop};
    std::set<std::shared_ptr<Peer>> peers;
    uint64_t serial = 0;

    Reply invoke(Event event, uint64_t id, View data = {}) {
        auto *bytes = lean_alloc_sarray(1, data.size(), data.size());
        if (!data.empty()) std::memcpy(lean_sarray_cptr(bytes), data.data(), data.size());
        lean_inc(callback);
        auto *result = lean_apply_4(callback, lean_box(event), lean_box_uint64(id),
                                    bytes, lean_io_mk_world());
        Reply reply{1011, {}}; // never expose an exception to the peer
        if (lean_io_result_is_ok(result)) {
            auto *value = lean_io_result_get_value(result);
            auto *body = lean_ctor_get(value, 0);
            auto size = lean_string_size(body) - 1;
            if (size <= outputLimit) {
                reply.code = lean_ctor_get_uint32(value, sizeof(void *));
                reply.body.assign(lean_string_cstr(body), size);
            }
        }
        lean_dec(result);
        return reply;
    }

    void accept();
    void run(uint16_t port);
};

// RFC 6455: a 16-byte nonce encoded in base64. Beast bounds the length
// but doesn't validate the field syntax before producing Sec-WebSocket-Accept.
bool validKey(View key) {
    constexpr char alphabet[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    return key.size() == 24 && key.substr(22) == "==" &&
           key.substr(0, 22).find_first_not_of(alphabet) == View::npos &&
           View("AQgw").find(key[21]) != View::npos;
}

bool jsonType(View value) {
    auto separator = value.find(';');
    if (!beast::iequals(http::detail::trim(value.substr(0, separator)), "application/json"))
        return false;
    if (separator == View::npos) return true;
    auto charset = http::detail::trim(value.substr(separator + 1));
    return beast::iequals(charset, "charset=utf-8") || beast::iequals(charset, "charset=\"utf-8\"");
}

struct Peer : std::enable_shared_from_this<Peer> {
    Server &host;
    uint64_t id;
    ws::stream<tcp::socket, false> socket; // no compression
    net::steady_timer deadline, pulse, poll;
    http::request_parser<http::string_body> parser;
    http::response<http::string_body> response;
    std::string raw, outgoing, pendingPing;
    // Beast needs spare read space for the empty final continuation of an
    // exactly-full message. read_message_max, not staging capacity, caps data.
    beast::flat_buffer input{inputLimit + 4096};
    uint64_t sequence = 0;
    bool active = false, closing = false, done = false, responding = false, pingWriting = false;

    Peer(Server &host, tcp::socket client)
        : host(host), id(++host.serial), socket(std::move(client)),
          deadline(host.loop), pulse(host.loop), poll(host.loop) {}

    void finish() {
        if (done) return;
        done = true;
        Error ignored;
        (void)socket.next_layer().close(ignored);
        deadline.cancel();
        pulse.cancel();
        poll.cancel();
        host.invoke(closed, id);
        host.peers.erase(shared_from_this());
    }

    void expire(std::chrono::seconds timeout) {
        deadline.expires_after(timeout);
        deadline.async_wait([self = shared_from_this()](Error ec) {
            if (!ec) self->finish();
        });
    }

    void reply(unsigned status, std::string json) {
        responding = true;
        response.version(11);
        response.result(status);
        response.keep_alive(false);
        response.set(Field::cache_control, "no-store");
        response.set(Field::content_type, "application/json");
        if (status == 401) response.set(Field::www_authenticate, "Bearer");
        response.body() = std::move(json);
        response.prepare_payload();
        http::async_write(socket.next_layer(), response,
            [self = shared_from_this()](Error ec, size_t) {
                if (ec || self->done) return self->finish();
                // A rejected body may be in flight. Closing with unread TCP data
                // can reset the connection before the peer receives the error.
                (void)self->socket.next_layer().shutdown(tcp::socket::shutdown_send, ec);
                if (ec) return self->finish();
                self->expire(1s);
                self->raw.resize(inputLimit);
                net::async_read(self->socket.next_layer(), net::buffer(self->raw),
                    [self](Error, size_t) { self->finish(); });
            });
    }

    void reject(unsigned status, const char *code) {
        reply(status, std::string(R"({"v":1,"op":"error","code":")") + code + "\"}");
    }

    void start() {
        expire(5s); // absolute header + body + response (or upgrade) deadline
        parser.header_limit(inputLimit);
        parser.body_limit(inputLimit);
        // Keep the raw header until checked for obsolete line folding. Beast
        // normalizes folded fields. Do not let that change an authority check.
        net::async_read_until(socket.next_layer(), net::dynamic_buffer(raw, inputLimit),
            "\r\n\r\n", [self = shared_from_this()](Error ec, size_t size) {
                if (self->done) return;
                if (ec) return self->finish();
                self->headers(size);
            });
    }

    void headers(size_t size) {
        View block(raw.data(), size);
        if (block.find("\r\n ") != View::npos || block.find("\r\n\t") != View::npos)
            return finish();
        Error ec;
        auto consumed = parser.put(net::buffer(raw.data(), size), ec);
        if (ec == http::error::body_limit) return reject(413, "tooLarge");
        if (ec || consumed != size || !parser.is_header_done()) return finish();
        auto &req = parser.get();
        if (req.version() != 11 || req.count(Field::host) != 1 || req[Field::host].empty() ||
            req.count(Field::content_length) > 1 || req[Field::content_length].find(',') != View::npos ||
            req.count(Field::transfer_encoding) || req.count(Field::expect))
            return reject(400, "invalid");
        if (req.count(Field::content_encoding)) return reject(415, "unsupportedMedia");
        if (req.count(Field::origin) && (req.count(Field::origin) != 1 || host.origin.empty() ||
            req[Field::origin] != host.origin)) return reject(403, "forbidden");
        auto auth = req[Field::authorization];
        if (req.count(Field::authorization) != 1 || !auth.starts_with("Bearer ") ||
            auth.size() == 7 || auth.substr(7).find_first_of(" ,\t") != View::npos ||
            host.invoke(authenticate, id, auth.substr(7)).code != 200)
            return reject(401, "unauthenticated");

        if (req.method() == http::verb::get && req.target() == "/v1/feed") {
            if (raw.size() != size || req.count(Field::content_length) ||
                !ws::is_upgrade(req) || req.count(Field::connection) != 1 || req.count(Field::upgrade) != 1 ||
                req.count(Field::sec_websocket_key) != 1 || !validKey(req[Field::sec_websocket_key]) ||
                req.count(Field::sec_websocket_version) != 1 || req[Field::sec_websocket_version] != "13" ||
                req.count(Field::sec_websocket_protocol) != 1)
                return reject(400, "upgradeRequired");
            // Subprotocol names are case sensitive unlike HTTP token_list::exists.
            for (auto offered : http::token_list{req[Field::sec_websocket_protocol]})
                if (offered == protocol) return upgrade();
            return reject(400, "upgradeRequired");
        }
        if (req.method() != http::verb::post || req.target() != "/v1/actors" ||
            req.count(Field::upgrade) || req.count(Field::content_length) != 1)
            return reject(400, "invalid");
        if (req.count(Field::content_type) != 1 || !jsonType(req[Field::content_type]))
            return reject(415, "unsupportedMedia");
        auto rest = raw.size() - size;
        net::buffer_copy(input.prepare(rest), net::buffer(raw.data() + size, rest));
        input.commit(rest);
        raw.clear();
        http::async_read(socket.next_layer(), input, parser,
            [self = shared_from_this()](Error ec, size_t) {
                if (self->done) return;
                if (ec || self->input.size()) return self->finish();
                auto result = self->host.invoke(post, self->id, self->parser.get().body());
                self->complete(std::move(result));
            });
    }

    // Reuse this peer's timer; leave the absolute HTTP deadline armed.
    // finish() disposes the waiter, not admitted application work.
    void complete(Reply result) {
        if (!result.code) {
            poll.expires_after(2ms);
            poll.async_wait([self = shared_from_this()](Error ec) {
                if (!ec && !self->done)
                    self->complete(self->host.invoke(pollPost, self->id));
            });
            return;
        }
        if (result.code < 200 || result.code > 599)
            return reject(503, "unknownCommit");
        reply(result.code, std::move(result.body));
    }

    void upgrade() {
        Error ec;
        (void)socket.next_layer().set_option(net::socket_base::send_buffer_size(65536), ec);
        if (ec) return finish();
        socket.read_message_max(inputLimit);
        socket.set_option(ws::stream_base::decorator([](ws::response_type &res) {
            res.set(Field::sec_websocket_protocol, protocol);
            res.set(Field::cache_control, "no-store");
        }));
        socket.async_accept(parser.get(), [self = shared_from_this()](Error ec) {
            if (ec || self->done) return self->finish();
            self->deadline.cancel();
            self->active = true;
            self->raw.clear();
            self->parser.get().erase(Field::authorization);
            if (self->host.invoke(opened, self->id).code) return self->stop(1011);
            self->beginFeed();
        });
    }

    void beginFeed() {
        socket.control_callback([this](ws::frame_type kind, View data) {
            if (kind == ws::frame_type::pong && data == pendingPing) pendingPing.clear();
        });
        read();
        beat();
        pull();
    }

    void read() {
        socket.async_read(input, [self = shared_from_this()](Error ec, size_t) {
            if (self->closing || self->done) return;
            if (ec) return self->finish(); // Beast sends protocol/UTF-8/size closes
            if (!self->socket.got_text()) return self->stop(1003);
            auto buf = self->input.data();
            View data(static_cast<const char *>(buf.data()), buf.size());
            auto result = self->host.invoke(message, self->id, data);
            self->input.consume(buf.size());
            if (result.code) return self->stop(result.code);
            self->read();
        });
    }

    // Never pull while a write is outstanding. Reads, policy checks and other
    // peers keep running even if the kernel transmit buffer stops draining.
    void pull() {
        auto result = host.invoke(next, id);
        if (result.code == 0) {
            poll.expires_after(20ms);
            poll.async_wait([self = shared_from_this()](Error ec) {
                if (!ec && !self->done && !self->closing) self->pull();
            });
            return;
        }
        if (result.code != 200) return stop(result.code);
        outgoing = std::move(result.body);
        socket.async_write(net::buffer(outgoing), [self = shared_from_this()](Error ec, size_t) {
            if (self->closing || self->done) return;
            if (ec) return self->finish();
            self->pull();
        });
    }

    void beat() {
        pulse.expires_after(host.interval);
        pulse.async_wait([self = shared_from_this()](Error ec) {
            if (ec || self->done || self->closing) return;
            if (auto code = self->host.invoke(heartbeat, self->id).code) return self->stop(code);
            // A stalled peer can retry with its cursor. Only policy failure revokes access.
            if (self->pingWriting || !self->pendingPing.empty()) return self->stop(1013);
            self->pingWriting = true;
            self->pendingPing = std::to_string(++self->sequence);
            self->socket.async_ping(ws::ping_data(self->pendingPing), [self](Error ec) {
                self->pingWriting = false;
                if (ec && !self->closing) self->finish();
            });
            self->beat();
        });
    }

    void stop(uint32_t code) {
        if (done || closing || responding) return;
        if (!active || !socket.is_open()) return finish();
        closing = true;
        expire(1s); // force release if a write or close handshake stalls
        pulse.cancel();
        poll.cancel();
        socket.async_close(ws::close_reason(static_cast<ws::close_code>(code)),
            [self = shared_from_this()](Error) { self->finish(); });
    }
};

void Server::accept() {
    listener.async_accept([this](Error ec, tcp::socket client) {
        if (!listener.is_open()) return;
        if (!ec && peers.size() < connections) {
            auto peer = std::make_shared<Peer>(*this, std::move(client));
            peers.insert(peer);
            peer->start();
        }
        accept();
    });
}

void Server::run(uint16_t port) {
    listener.open(tcp::v4());
    listener.bind({net::ip::address_v4::loopback(), port});
    listener.listen(connections);
    if (invoke(listening, listener.local_endpoint().port()).code)
        throw std::runtime_error("startup");
    signals.async_wait([this](Error ec, int) {
        if (ec) return;
        listener.close();
        auto snapshot = peers;
        for (auto &peer : snapshot) peer->stop(1001);
    });
    accept();
    loop.run();
}
} // namespace

extern "C" lean_obj_res reprise_transport_run(uint16_t port, uint32_t interval,
                                               b_lean_obj_arg origin, b_lean_obj_arg callback) {
    try {
        Server server{callback, {lean_string_cstr(origin), lean_string_size(origin) - 1},
                      std::chrono::milliseconds(interval)};
        if (!interval || server.origin == "null" || server.origin.find_first_of(" ,\t\r\n") != std::string::npos)
            throw std::invalid_argument("configuration");
        server.run(port);
        return lean_io_result_mk_ok(lean_box(0));
    } catch (...) {
        return lean_io_result_mk_error(lean_mk_io_user_error(lean_mk_string("transport failed")));
    }
}
