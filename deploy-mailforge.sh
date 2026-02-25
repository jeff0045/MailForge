#!/bin/bash
set -e

echo "=========================================="
echo "  MailForge OVH Deployment Script"
echo "=========================================="

# Update system
echo "[1/7] Updating system..."
sudo apt-get update -y

# Install Node.js 20
echo "[2/7] Installing Node.js 20..."
curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
sudo apt-get install -y nodejs

# Install PostgreSQL
echo "[3/7] Installing PostgreSQL..."
sudo apt-get install -y postgresql postgresql-contrib
sudo systemctl start postgresql
sudo systemctl enable postgresql

# Create database and user
echo "[4/7] Creating database..."
sudo -u postgres psql -c "CREATE USER mailforge WITH PASSWORD 'mailforge_secure_2024';" 2>/dev/null || true
sudo -u postgres psql -c "CREATE DATABASE mailforge OWNER mailforge;" 2>/dev/null || true
sudo -u postgres psql -c "GRANT ALL PRIVILEGES ON DATABASE mailforge TO mailforge;" 2>/dev/null || true

# Install PM2 globally
echo "[5/7] Installing PM2..."
sudo npm install -g pm2

# Install Nginx
echo "[6/7] Installing Nginx..."
sudo apt-get install -y nginx
sudo systemctl start nginx
sudo systemctl enable nginx

echo "[7/7] Deployment prerequisites complete!"
echo ""
echo "Versions installed:"
echo "  Node.js: $(node --version)"
echo "  npm: $(npm --version)"
echo "  PM2: $(pm2 --version)"
echo "  PostgreSQL: $(psql --version)"
echo "  Nginx: $(nginx -v 2>&1)"
