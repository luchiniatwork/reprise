// OS and libcrypto primitives only; no network or policy decisions.
#include <lean/lean.h>
#include <openssl/crypto.h>
#include <openssl/rand.h>
#include <openssl/sha.h>
#include <fcntl.h>
#include <sys/stat.h>
#include <unistd.h>
#include <string.h>

static lean_obj_res error(void) {
    return lean_io_result_mk_error(lean_mk_io_user_error(lean_mk_string("private input unavailable")));
}

lean_obj_res reprise_private_read(b_lean_obj_arg path) {
    const char *name = lean_string_cstr(path);
    if (strlen(name) + 1 != lean_string_size(path)) return error();
    int fd = open(name, O_RDONLY | O_CLOEXEC | O_NOFOLLOW | O_NONBLOCK);
    if (fd < 0) return error();
    struct stat st;
    if (fstat(fd, &st) || !S_ISREG(st.st_mode) || st.st_uid != geteuid() ||
        (st.st_mode & (S_IRWXG | S_IRWXO)) || st.st_size < 1 || st.st_size > 65536) {
        close(fd);
        return error();
    }
    size_t size = st.st_size;
    lean_object *out = lean_alloc_sarray(1, size, size);
    unsigned char extra;
    int valid = read(fd, lean_sarray_cptr(out), size) == st.st_size && read(fd, &extra, 1) == 0;
    close(fd);
    if (valid) return lean_io_result_mk_ok(out);
    lean_dec(out);
    return error();
}

uint8_t reprise_private_equal(b_lean_obj_arg a, b_lean_obj_arg b) {
    return lean_sarray_size(a) == lean_sarray_size(b) &&
        !CRYPTO_memcmp(lean_sarray_cptr(a), lean_sarray_cptr(b), lean_sarray_size(a));
}

static lean_obj_res hex(const unsigned char bytes[32]) {
    char result[64];
    const char alphabet[] = "0123456789abcdef";
    for (int i = 0; i < 32; ++i) {
        result[2*i] = alphabet[bytes[i] >> 4];
        result[2*i+1] = alphabet[bytes[i] & 15];
    }
    return lean_io_result_mk_ok(lean_mk_string_from_bytes(result, sizeof(result)));
}

lean_obj_res reprise_private_nonce(void) {
    unsigned char bytes[32];
    if (RAND_bytes(bytes, sizeof(bytes)) != 1) return error();
    return hex(bytes);
}

lean_obj_res reprise_private_digest(b_lean_obj_arg data) {
    unsigned char bytes[SHA256_DIGEST_LENGTH];
    if (!SHA256(lean_sarray_cptr(data), lean_sarray_size(data), bytes)) return error();
    return hex(bytes);
}
