// The containing path and its owner are trusted. Exclude another copy of
// this host, not a malicious local writer or a concurrent file replacement.
#include <lean/lean.h>
#include <errno.h>
#include <fcntl.h>
#include <string.h>
#include <sys/file.h>
#include <sys/stat.h>
#include <unistd.h>

static const mode_t permissions = S_IRWXU | S_IRWXG | S_IRWXO;

static int file_state(int dir, const char *name) {
    struct stat st;
    if (fstatat(dir, name, &st, AT_SYMLINK_NOFOLLOW)) return errno == ENOENT ? 0 : -1;
    if (!S_ISREG(st.st_mode) || st.st_uid != geteuid() || st.st_nlink != 1 ||
        (st.st_mode & permissions) != (S_IRUSR | S_IWUSR)) return -1;
    return 1;
}

static int valid(int dir) {
    struct stat st;
    if (fstat(dir, &st) || st.st_uid != geteuid() || (st.st_mode & permissions) != S_IRWXU ||
        flock(dir, LOCK_EX | LOCK_NB) || file_state(dir, "policy.json") != 1) return 0;
    int actors = file_state(dir, "actors.sqlite");
    if (actors < 0 || actors != file_state(dir, "provider.sqlite")) return 0;
    const char *sidecars[] = {
        "actors.sqlite-wal", "actors.sqlite-shm", "actors.sqlite-journal",
        "provider.sqlite-wal", "provider.sqlite-shm", "provider.sqlite-journal"
    };
    for (size_t i = 0; i < sizeof(sidecars)/sizeof(*sidecars); ++i) {
        int state = file_state(dir, sidecars[i]);
        if (state < 0 || state > actors) return 0;
    }
    return 1;
}

lean_obj_res reprise_owner_acquire(b_lean_obj_arg path) {
    umask(S_IRWXG | S_IRWXO);
    const char *name = lean_string_cstr(path);
    size_t len = strlen(name);
    if (len > 1 && len + 1 == lean_string_size(path) && name[0] == '/' && name[len-1] != '/') {
        int fd = open(name, O_RDONLY | O_DIRECTORY | O_CLOEXEC | O_NOFOLLOW);
        if (fd >= 0) {
            if (valid(fd)) return lean_io_result_mk_ok(lean_box_uint32((uint32_t)fd));
            close(fd);
        }
    }
    return lean_io_result_mk_error(lean_mk_io_user_error(lean_mk_string("private state unavailable")));
}

lean_obj_res reprise_owner_release(uint32_t fd) {
    close((int)fd);
    return lean_io_result_mk_ok(lean_box(0));
}
