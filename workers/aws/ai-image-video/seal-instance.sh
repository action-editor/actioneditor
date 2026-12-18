#!/bin/bash
# The last step before an AMI is cut: nothing of the builder may stay on it.
# AWS Marketplace scans for this (authorized_keys, passwords, history, keys).
set -euo pipefail

if [ "$(id -u)" != "0" ]; then
	echo "Run as root." >&2
	exit 1
fi

# SSH: no key, no host key. cloud-init writes the buyer's key and new host keys on first boot.
find / -xdev -name authorized_keys -path '*/.ssh/*' -exec rm -f {} + 2>/dev/null || true
rm -f /etc/ssh/ssh_host_*
# Password sign-in off, root sign-in off.
install -d /etc/ssh/sshd_config.d
cat > /etc/ssh/sshd_config.d/90-ec-panel.conf <<'EOF'
PasswordAuthentication no
PermitRootLogin no
EOF
passwd -l root >/dev/null 2>&1 || true

# Shell history, credentials and caches.
for home in /root /home/*; do
	[ -d "$home" ] || continue
	rm -f "$home"/.bash_history "$home"/.python_history "$home"/.lesshst "$home"/.viminfo "$home"/.wget-hsts
	rm -rf "$home"/.aws "$home"/.docker "$home"/.git-credentials "$home"/.config/gh "$home"/.cache "$home"/.npm
done
unset HISTFILE
history -c 2>/dev/null || true

# Docker registry logins.
rm -f /root/.docker/config.json

# cloud-init runs again on the buyer's first boot (instance ID, hostname, key).
cloud-init clean --logs --seed 2>/dev/null || cloud-init clean --logs || true
truncate -s 0 /etc/machine-id
rm -f /var/lib/dbus/machine-id

# Logs.
journalctl --rotate >/dev/null 2>&1 || true
journalctl --vacuum-time=1s >/dev/null 2>&1 || true
find /var/log -type f \( -name '*.gz' -o -name '*.1' -o -name '*.old' \) -delete
find /var/log -type f -exec truncate -s 0 {} +

apt-get clean
rm -rf /tmp/* /var/tmp/*
sync
echo "Sealed."
