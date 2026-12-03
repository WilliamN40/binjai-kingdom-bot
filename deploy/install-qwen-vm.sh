#!/usr/bin/env bash
# One-time setup on the host for /qwen server commands (the owner's ✅ on each card runs it as root).
#
#   sudo APP_DIR=/home/ubuntu/binjaibot bash deploy/install-qwen-vm.sh
#
# Installs binjaibot-qwen-vm.path/.service (run deploy/qwen-vm.py when the bot writes
# data/qwen-vm/requests/<id>.json). Nothing runs until QWEN_VM_ENABLED=true is in the host's .env.
set -euo pipefail
APP_DIR=${APP_DIR:-/home/ubuntu/binjaibot}
Q="$APP_DIR/data/qwen-vm"
mkdir -p "$Q/requests" "$Q/results"
chown "$(stat -c %u:%g "$APP_DIR/data")" "$Q" "$Q/requests" "$Q/results"
install -d -m 700 /var/lib/binjaibot-qwen-vm
for unit in binjaibot-qwen-vm.path binjaibot-qwen-vm.service; do
  sed -e "s#__APP_DIR__#$APP_DIR#g" "$APP_DIR/deploy/$unit" > "/etc/systemd/system/$unit"
done
systemctl daemon-reload
systemctl enable --now binjaibot-qwen-vm.path
echo "Installed. Server commands run only while QWEN_VM_ENABLED=true is in $APP_DIR/.env."
