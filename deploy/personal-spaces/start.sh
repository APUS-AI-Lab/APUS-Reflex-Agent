#!/bin/sh
set -eu
case "$1" in
  ssh) exec /usr/bin/ssh -NT -o BatchMode=yes -o ExitOnForwardFailure=yes -o StreamLocalBindUnlink=yes -o ServerAliveInterval=30 -o ServerAliveCountMax=3 -L "$PWD/runtime/pool.sock:/run/apus-spaces/control.sock" gpu004 ;;
  web) exec venv/bin/python -EBs web.py ;;
  tunnel) exec venv/bin/python -IB tunnel.py ;;
  *) exit 2 ;;
esac
