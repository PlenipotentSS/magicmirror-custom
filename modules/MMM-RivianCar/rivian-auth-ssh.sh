#!/bin/sh
# Forced command for Wren's mirror-auth SSH key on Mirror 2. In ~/.ssh/authorized_keys:
#   from="10.10.10.60",command="/home/magicmirror/MagicMirror/modules/MMM-RivianCar/rivian-auth-ssh.sh",restrict ssh-ed25519 AAAA... wren-mirror-auth
# That key can only run: status | request | code <digits>. Anything else is refused.
set -f
DIR="$(dirname "$0")"
NODE=/usr/bin/node
# shellcheck disable=SC2086
set -- $SSH_ORIGINAL_COMMAND
case "$1" in
  status|request)
    [ $# -eq 1 ] || { echo '{"result":"error","code":"USAGE","message":"no arguments allowed"}'; exit 2; }
    exec "$NODE" "$DIR/rivian-auth.js" "$1" ;;
  code)
    if [ $# -ne 2 ] || ! printf '%s' "$2" | grep -Eqx '[0-9]{4,8}'; then
      echo '{"result":"error","code":"BAD_CODE","message":"code must be 4-8 digits"}'; exit 2
    fi
    exec "$NODE" "$DIR/rivian-auth.js" code "$2" ;;
  *)
    echo '{"result":"error","code":"NOT_ALLOWED","message":"allowed: status | request | code <digits>"}'; exit 2 ;;
esac
