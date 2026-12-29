// Browser ABI: an instance owns one serial private session. No JS callbacks.
#include <lean/lean.h>
#include "runtime/alloc.h"
#include "runtime/object.h"

extern "C" {
lean_obj_res reprise_open();
lean_obj_res reprise_dispatch(lean_obj_arg session, lean_obj_arg request);
void initialize_constants();

// object.cpp can route a runtime panic here. Do not expose diagnostics or
// continue after a panic. Init.System.IO and its OS handles are not linked.
lean_obj_res lean_io_eprintln(lean_obj_arg) { __builtin_trap(); }

static lean_object *session;
static lean_object *reply;

void start() {
    if (session) __builtin_trap();
    lean::initialize_alloc();
    lean::initialize_object();
    lean_set_exit_on_panic(true);
    initialize_constants();
    session = reprise_open();
}

const char *exchange(const char *data, size_t length) {
    if (!session || reply) __builtin_trap();
    lean_inc(session);
    reply = reprise_dispatch(session, lean_mk_string_from_bytes(data, length));
    if (lean_io_result_is_error(reply)) __builtin_trap();
    return lean_string_cstr(lean_io_result_get_value(reply));
}

size_t reply_size() {
    return lean_string_size(lean_io_result_get_value(reply)) - 1;
}

void release() {
    lean_dec(reply);
    reply = nullptr;
}
}
