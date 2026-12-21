# Append to toolsFor alongside pkgs.stdenv.cc. Only the headers are used by
# the service; OpenSSL and Python are for the loopback gate.
pkgs: [
  pkgs.boost.dev
  pkgs.openssl.bin
  (pkgs.python3.withPackages (p: [ p.websockets ]))
]
