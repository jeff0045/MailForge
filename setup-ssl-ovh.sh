#!/bin/bash
# MailForge SSL Setup Script for OVH Server
# Run this on the OVH server: sudo ./setup-ssl-ovh.sh

set -e

DOMAIN="admin.play-777-now.com"
EMAIL="admin@play-777-now.com"

echo "🔒 MailForge SSL Setup"
echo "======================"
echo "Domain: $DOMAIN"
echo ""

# Step 1: Install Certbot
echo "📦 Step 1: Installing Certbot..."
apt-get update -qq
apt-get install -y certbot python3-certbot-nginx

# Step 2: Update Nginx config for the domain
echo "🔧 Step 2: Configuring Nginx for $DOMAIN..."

cat > /etc/nginx/sites-available/mailforge << 'NGINX'
server {
    listen 80;
    server_name admin.play-777-now.com;

    location / {
        proxy_pass http://127.0.0.1:5000;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection 'upgrade';
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_cache_bypass $http_upgrade;
        proxy_read_timeout 86400;
    }
}
NGINX

# Enable the site
ln -sf /etc/nginx/sites-available/mailforge /etc/nginx/sites-enabled/
rm -f /etc/nginx/sites-enabled/default 2>/dev/null || true

# Test nginx config
nginx -t

# Reload nginx
systemctl reload nginx

# Step 3: Get SSL Certificate
echo "🔐 Step 3: Obtaining SSL certificate..."
certbot --nginx -d $DOMAIN --non-interactive --agree-tos --email $EMAIL --redirect

# Step 4: Setup auto-renewal
echo "🔄 Step 4: Setting up auto-renewal..."
systemctl enable certbot.timer
systemctl start certbot.timer

echo ""
echo "✅ SSL Setup Complete!"
echo "🌐 Your app is now available at: https://$DOMAIN"
echo ""
echo "Certificate renewal is automatic via systemd timer."
certbot certificates
