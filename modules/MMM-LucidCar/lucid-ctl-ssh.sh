#!/bin/sh
# Forced command for Wren's car-control SSH key on Mirror 2. In ~/.ssh/authorized_keys:
#   from="10.10.10.60",command="/home/magicmirror/MagicMirror/modules/MMM-LucidCar/lucid-ctl-ssh.sh",restrict ssh-ed25519 AAAA... wren-car-ctl
# That key can only run: status | climate on [°C] | climate off. Anything else is refused.
set -f
DIR="$(dirname "$0")"
NODE=/usr/bin/node
# shellcheck disable=SC2086
set -- $SSH_ORIGINAL_COMMAND
deny() { echo "{\"result\":\"error\",\"code\":\"NOT_ALLOWED\",\"message\":\"$1\"}"; exit 2; }
case "$1" in
  status)
    [ $# -eq 1 ] || deny "no arguments allowed"
    exec "$NODE" "$DIR/lucid-ctl.js" status ;;
  climate)
    case "$2" in
      off) [ $# -eq 2 ] || deny "climate off takes no arguments"
           exec "$NODE" "$DIR/lucid-ctl.js" climate off ;;
      on)  if [ $# -eq 2 ]; then exec "$NODE" "$DIR/lucid-ctl.js" climate on; fi
           [ $# -eq 3 ] && printf '%s' "$3" | grep -Eqx '[0-9]{2}(\.[05])?' || deny "temperature must look like 21 or 21.5"
           exec "$NODE" "$DIR/lucid-ctl.js" climate on "$3" ;;
      *)   deny "climate on [C] | climate off" ;;
    esac ;;
  *) deny "allowed: status | climate on [C] | climate off" ;;
esac
