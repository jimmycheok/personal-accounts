#!/usr/bin/env bash
#
# EC2 user-data for the production host (Ubuntu 24.04). Runs once, as root, at first boot.
# Access is through SSM only: no SSH key, no port 22.

set -euxo pipefail
export DEBIAN_FRONTEND=noninteractive

apt-get update
apt-get install -y docker.io docker-compose-v2 nginx certbot python3-certbot-nginx git
snap install aws-cli --classic

# Second guard behind the compose file's own limits; an unrotated log filled the old disk.
mkdir -p /etc/docker
cat > /etc/docker/daemon.json <<'JSON'
{"log-driver":"json-file","log-opts":{"max-size":"10m","max-file":"3"}}
JSON
systemctl restart docker

# The web image builds on this box; swap keeps a Vite build from OOM-killing the stack.
if [ ! -f /swapfile ]; then
  fallocate -l 2G /swapfile
  chmod 600 /swapfile
  mkswap /swapfile
  swapon /swapfile
  echo '/swapfile none swap sw 0 0' >> /etc/fstab
fi

rm -f /etc/nginx/sites-enabled/default
systemctl reload nginx

[ -d /root/personal-accounts ] || \
  git clone -b production-aws https://github.com/jimmycheok/personal-accounts.git /root/personal-accounts
