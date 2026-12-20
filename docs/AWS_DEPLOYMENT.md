# Dependency Doctor — AWS EC2 Deployment (Amazon Linux 2023 + systemd + Nginx)

Target host: **Amazon Linux 2023**, Python **3.12**, Public IP **`3.107.71.191`**, no Docker.

## 1. EC2 Security Group & DNS Prerequisites

- Inbound rules:
  - `22/tcp`: Admin IP only
  - `80/tcp`: `0.0.0.0/0` (Certbot HTTP-01 + redirect to HTTPS)
  - `443/tcp`: `0.0.0.0/0` (Nginx HTTPS reverse proxy)
  - **Do NOT open ports `8000` or `8001` publicly.**
- Outbound rules: `443/tcp` to GitHub (`api.github.com`, `github.com`) and Google Gemini (`generativelanguage.googleapis.com`).
- DNS: Point a real domain `A` record (`YOUR_DOMAIN`) at `3.107.71.191` before running Certbot so TLS certificates and HTTPS `GITHUB_CALLBACK_URL` work.

## 2. Amazon Linux 2023 Provisioning Commands

Run on the EC2 instance via SSH:

```bash
# 1. Install Python 3.12, Git, and Nginx
sudo dnf update -y
sudo dnf install -y python3.12 python3.12-pip git nginx certbot python3-certbot-nginx

# 2. Deploy code and create virtual environment
sudo mkdir -p /opt/dependency-doctor /var/www/certbot
sudo chown -R ec2-user:ec2-user /opt/dependency-doctor
cd /opt/dependency-doctor
git clone <YOUR_REPO_URL> .
python3.12 -m venv .venv
.venv/bin/python -m pip install --upgrade pip
.venv/bin/python -m pip install -r backend/requirements.txt -r cloud/requirements.txt -r cloud/requirements-ai.txt

# 3. Install runtime secrets outside Git
cp .env.example .env
mkdir -p secrets
# Upload GitHub App PEM key to /opt/dependency-doctor/secrets/github_app.pem
chmod 600 .env secrets/github_app.pem
```

Populate `/opt/dependency-doctor/.env` with:
- `APP_ENV=production`
- `GITHUB_APP_ID`, `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`, `GITHUB_APP_SLUG`
- `GITHUB_PRIVATE_KEY_PATH=/opt/dependency-doctor/secrets/github_app.pem`
- `GITHUB_CALLBACK_URL=https://YOUR_DOMAIN/cloud/auth/github/callback`
- `PUBLIC_API_URL=https://YOUR_DOMAIN`
- `SESSION_SECRET=<random 48-byte URL-safe string>`
- `AI_ENABLED=true`, `GEMINI_API_KEY=<key>`, `GEMINI_MODEL_ID=gemini-3.5-flash-lite`
- `CLOUD_AUTH_VERIFY_URL=http://127.0.0.1:8001/auth/me`
- `ANALYSIS_IN_PROCESS=true`

## 3. Install systemd Units & Nginx Config

```bash
# Copy systemd units
sudo cp /opt/dependency-doctor/infrastructure/aws/dependency-doctor-analysis.service /etc/systemd/system/
sudo cp /opt/dependency-doctor/infrastructure/aws/dependency-doctor.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now dependency-doctor.service dependency-doctor-analysis.service

# Configure Nginx (replace YOUR_DOMAIN first!)
sudo cp /opt/dependency-doctor/infrastructure/aws/nginx.dependency-doctor.conf /etc/nginx/conf.d/dependency-doctor.conf
sudo sed -i 's/YOUR_DOMAIN/api.example.com/g' /etc/nginx/conf.d/dependency-doctor.conf

# Issue Let's Encrypt certificate (requires DNS A record -> 3.107.71.191)
sudo certbot --nginx -d api.example.com
sudo nginx -t
sudo systemctl enable --now nginx
```

## 4. Health Verification Commands

**On Amazon Linux (local check):**
```bash
sudo systemctl status dependency-doctor-analysis dependency-doctor nginx
curl -fsS http://127.0.0.1:8000/health
curl -fsS http://127.0.0.1:8001/health
curl -fsS https://YOUR_DOMAIN/analysis/health
curl -fsS https://YOUR_DOMAIN/cloud/health
```

**On Windows CMD (client check):**
```cmd
curl.exe -fsS https://YOUR_DOMAIN/analysis/health
curl.exe -fsS https://YOUR_DOMAIN/cloud/health
```

## 5. GitHub App & VS Code Extension Setup

1. In GitHub App settings, set **Callback URL** to `https://YOUR_DOMAIN/cloud/auth/github/callback`.
2. On user workstations, install only the VSIX in Windows CMD / PowerShell:
   ```cmd
   code --install-extension extension\dependency-doctor-0.1.0.vsix
   ```
3. In VS Code Settings (`settings.json`):
   ```json
   {
     "dependencyDoctor.analysisApiUrl": "https://YOUR_DOMAIN/analysis",
     "dependencyDoctor.cloudApiUrl": "https://YOUR_DOMAIN/cloud",
     "dependencyDoctor.enableAIDiagnosis": true
   }
   ```
