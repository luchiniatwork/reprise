# Extra shell packages for the transport. Only the headers are used by
# the adapter. The public library also uses libcrypto for bearer comparison
# and random handles. The CLI and Python are for the loopback gate.
pkgs: [
  pkgs.boost.dev
  pkgs.openssl.dev
  pkgs.openssl.bin
  (pkgs.python3.withPackages (p: [ p.websockets ]))
]
