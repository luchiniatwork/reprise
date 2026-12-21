// Lean 4.37 native ABI. All Lean arguments are borrowed for one call.
#include <dlfcn.h>
#include <lean/lean.h>
#include <pthread.h>
#include <sqlite3.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>

#if SQLITE_VERSION_NUMBER != 3054000
#error Review the pinned SQLite version before changing headers
#endif

static lean_obj_res failure(const char *operation, int code) {
    // Do not put SQL, paths, bound values or sqlite3_errmsg() in errors.
    char message[128];
    snprintf(message, sizeof message, "SQLite %s (%d)", operation, code);
    return lean_io_result_mk_error(lean_mk_io_user_error(lean_mk_string(message)));
}

static int runtime_ok(void) {
    Dl_info info;
    struct stat expected, actual;
    return dladdr((void *)sqlite3_libversion, &info) &&
        stat(REPRISE_SQLITE_FILE, &expected) == 0 && stat(info.dli_fname, &actual) == 0 &&
        actual.st_dev == expected.st_dev && actual.st_ino == expected.st_ino &&
        sqlite3_libversion_number() == SQLITE_VERSION_NUMBER &&
        strcmp(sqlite3_sourceid(), SQLITE_SOURCE_ID) == 0 && sqlite3_threadsafe();
}

lean_obj_res reprise_sqlite_runtime(void) {
    if (!runtime_ok()) return failure("runtime mismatch", SQLITE_MISMATCH);
    return lean_io_result_mk_ok(lean_mk_string(SQLITE_VERSION " " REPRISE_SQLITE_FILE));
}

// Connection ownership is confined to the dedicated worker. Reject escaped
// handles without dereferencing their (possibly already closed) database.
static _Thread_local lean_object *owner;
static lean_external_class *connection_class;
static pthread_once_t once = PTHREAD_ONCE_INIT;

typedef struct { sqlite3 *db; int internal; } Connection;

static void finalize(void *data) {
    Connection *c = data;
    if (c->db) sqlite3_close_v2(c->db);
    free(c);
}

static void visit(void *data, b_lean_obj_arg f) { (void)data; (void)f; }
static void register_class(void) { connection_class = lean_register_external_class(finalize, visit); }

// Transaction control and connection settings belong to the worker, not jobs.
static int authorize(void *data, int action, const char *a, const char *b,
                     const char *schema, const char *source) {
    (void)a; (void)b; (void)schema; (void)source;
    if (((Connection *)data)->internal) return SQLITE_OK;
    switch (action) {
    case SQLITE_TRANSACTION: case SQLITE_SAVEPOINT: case SQLITE_PRAGMA:
    case SQLITE_ATTACH: case SQLITE_DETACH:
        return SQLITE_DENY;
    default: return SQLITE_OK;
    }
}

static int contains_nul(b_lean_obj_arg s) {
    return strlen(lean_string_cstr(s)) != lean_string_size(s) - 1;
}

lean_obj_res reprise_sqlite_open(b_lean_obj_arg path, uint8_t reader) {
    if (!runtime_ok()) return failure("runtime mismatch", SQLITE_MISMATCH);
    if (owner || contains_nul(path)) return failure("open", SQLITE_MISUSE);
    pthread_once(&once, register_class);
    Connection *c = calloc(1, sizeof *c);
    if (!c) return failure("allocate", SQLITE_NOMEM);
    int flags = reader ? SQLITE_OPEN_READONLY : SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE;
    int rc = sqlite3_open_v2(lean_string_cstr(path), &c->db,
        flags | SQLITE_OPEN_PRIVATECACHE | SQLITE_OPEN_EXRESCODE, NULL);
    if (rc == SQLITE_OK && sqlite3_db_readonly(c->db, "main") != reader) rc = SQLITE_READONLY;
    if (rc == SQLITE_OK) rc = sqlite3_set_authorizer(c->db, authorize, c);
    if (rc != SQLITE_OK) {
        finalize(c);
        return failure("open", rc);
    }
    owner = lean_alloc_external(connection_class, c);
    return lean_io_result_mk_ok(owner);
}

lean_obj_res reprise_sqlite_close(b_lean_obj_arg handle) {
    if (handle != owner) return failure("owner", SQLITE_MISUSE);
    Connection *c = lean_get_external_data(handle);
    owner = NULL;
    int rc = sqlite3_close(c->db); // BUSY is a leak, not a successful shutdown.
    if (rc != SQLITE_OK) return failure("close", rc);
    c->db = NULL;
    return lean_io_result_mk_ok(lean_box(0));
}

lean_obj_res reprise_sqlite_active(b_lean_obj_arg handle) {
    if (handle != owner) return failure("owner", SQLITE_MISUSE);
    Connection *c = lean_get_external_data(handle);
    return lean_io_result_mk_ok(lean_box(!sqlite3_get_autocommit(c->db)));
}

// Match Sqlite.Value. SQLite owns a copy even if the Lean array is released.
enum { V_NULL, V_INTEGER, V_TEXT, V_BLOB };
static int bind_value(sqlite3_stmt *stmt, int i, b_lean_obj_arg v) {
    switch (lean_obj_tag(v)) {
    case V_NULL: return sqlite3_bind_null(stmt, i);
    case V_INTEGER: return sqlite3_bind_int64(stmt, i, (int64_t)lean_ctor_get_uint64(v, 0));
    case V_TEXT: {
        lean_object *s = lean_ctor_get(v, 0);
        return sqlite3_bind_text64(stmt, i, lean_string_cstr(s), lean_string_size(s) - 1,
                                   SQLITE_TRANSIENT, SQLITE_UTF8);
    }
    case V_BLOB: {
        lean_object *bytes = lean_ctor_get(v, 0);
        return sqlite3_bind_blob64(stmt, i, lean_sarray_cptr(bytes), lean_sarray_size(bytes), SQLITE_TRANSIENT);
    }
    default: return SQLITE_MISMATCH;
    }
}

static int column(sqlite3_stmt *stmt, int i, lean_object **out) {
    int kind = sqlite3_column_type(stmt, i);
    if (kind == SQLITE_NULL) {
        *out = lean_box(V_NULL);
    } else if (kind == SQLITE_INTEGER) {
        *out = lean_alloc_ctor(V_INTEGER, 0, sizeof(uint64_t));
        lean_ctor_set_uint64(*out, 0, (uint64_t)sqlite3_column_int64(stmt, i));
    } else if (kind == SQLITE_TEXT || kind == SQLITE_BLOB) {
        const void *p = kind == SQLITE_TEXT ? sqlite3_column_text(stmt, i) : sqlite3_column_blob(stmt, i);
        size_t n = sqlite3_column_bytes(stmt, i);
        if (!p && (kind == SQLITE_TEXT || n || sqlite3_errcode(sqlite3_db_handle(stmt)) == SQLITE_NOMEM))
            return SQLITE_NOMEM;
        lean_object *data;
        if (kind == SQLITE_TEXT) {
            data = lean_mk_string_from_bytes(p, n);
            if (lean_string_size(data) != n + 1 || memcmp(lean_string_cstr(data), p, n)) {
                lean_dec(data);
                return SQLITE_MISMATCH;
            }
        } else {
            data = lean_alloc_sarray(1, n, n);
            if (n) memcpy(lean_sarray_cptr(data), p, n);
        }
        *out = lean_alloc_ctor(kind == SQLITE_TEXT ? V_TEXT : V_BLOB, 1, 0);
        lean_ctor_set(*out, 0, data);
    } else return SQLITE_MISMATCH; // no lossy REAL coercion
    return SQLITE_OK;
}

lean_obj_res reprise_sqlite_run(b_lean_obj_arg handle, b_lean_obj_arg sql,
                                b_lean_obj_arg args, uint8_t internal) {
    if (handle != owner) return failure("owner", SQLITE_MISUSE);
    Connection *c = lean_get_external_data(handle);
    if (!internal && sqlite3_get_autocommit(c->db)) return failure("inactive", SQLITE_ABORT);
    if (contains_nul(sql)) return failure("statement", SQLITE_MISUSE);
    c->internal = internal;
    sqlite3_stmt *stmt = NULL;
    const char *tail;
    int rc = sqlite3_prepare_v2(c->db, lean_string_cstr(sql), -1, &stmt, &tail);
    if (rc == SQLITE_OK && (!stmt || *tail)) rc = SQLITE_MISUSE;
    size_t count = lean_array_size(args);
    if (rc == SQLITE_OK && count != (size_t)sqlite3_bind_parameter_count(stmt)) rc = SQLITE_RANGE;
    for (size_t i = 0; rc == SQLITE_OK && i < count; ++i)
        rc = bind_value(stmt, (int)i + 1, lean_array_get_core(args, i));

    lean_object *rows = lean_mk_empty_array();
    while (rc == SQLITE_OK && (rc = sqlite3_step(stmt)) == SQLITE_ROW) {
        lean_object *row = lean_mk_empty_array();
        rc = SQLITE_OK;
        for (int i = 0; i < sqlite3_column_count(stmt); ++i) {
            lean_object *value;
            rc = column(stmt, i, &value);
            if (rc != SQLITE_OK) break;
            row = lean_array_push(row, value);
        }
        rows = lean_array_push(rows, row);
    }
    int final_rc = sqlite3_finalize(stmt);
    if (rc == SQLITE_DONE) rc = final_rc;
    if (rc != SQLITE_OK) {
        lean_dec(rows);
        return failure("statement", rc);
    }
    return lean_io_result_mk_ok(rows);
}
