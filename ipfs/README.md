# Yappr IPFS Deployment

Deploy Yappr on IPFS with a simple docker-compose setup. This allows anyone to run their own IPFS-hosted instance of Yappr.

## Quick Start

```bash
# Clone the repository
git clone https://github.com/PastaPastaPasta/yappr.git
cd yappr/ipfs

# Start the containers
docker compose up -d --build

# Watch the logs to see build progress
docker logs -f yappr-publisher
```

The publisher will:
1. Wait for the IPFS daemon to be ready
2. Clone the repository and build the mainnet release (`npm run build:mainnet`, the site served at https://yap.pr)
3. Pin the build output to IPFS
4. Publish to IPNS for a stable address
5. Poll for new commits every 5 minutes

## Access Your Instance

Once you see the "Published!" message in the logs, you can access Yappr via a subdomain gateway:

```
https://<CID>.ipfs.dweb.link/
```

The app loads its assets from the site root, so it needs a subdomain gateway
(or a DNSLink domain). Path gateways such as `https://ipfs.io/ipfs/<CID>/` serve
the page without its scripts.

## Configuration

Edit environment variables in `docker-compose.yml`:

| Variable | Default | Description |
|----------|---------|-------------|
| `REPO_URL` | `https://github.com/PastaPastaPasta/yappr.git` | Git repository to build |
| `BRANCH` | `master` | Branch to track |
| `BUILD_SCRIPT` | `build:mainnet` | npm script that builds the site: `build:mainnet` for mainnet (yap.pr), `build` for the testnet release. Also read from the shell: `BUILD_SCRIPT=build docker compose up -d` |
| `BUILD_DIR_REL` | `out` | Build output directory |
| `IPNS_KEY` | `yappr-latest` | IPNS key name |
| `POLL_SECONDS` | `300` | Polling interval for new commits |

### Deploy Your Own Fork

```yaml
environment:
  REPO_URL: "https://github.com/YOUR_USERNAME/yappr.git"
  BRANCH: "main"
```

The publisher script is baked into the image, so after pulling a new version
run `docker compose up -d --build`. Changing `BUILD_SCRIPT` rebuilds and
republishes even when the commit has not changed.

## Setting Up a Custom Domain (DNSLink)

To access Yappr via a custom domain:

1. Get your IPNS key ID from the publisher logs
2. Add a DNS TXT record:
   ```
   _dnslink.yappr.yourdomain.com  TXT  "dnslink=/ipns/<IPNS-KEY-ID>"
   ```
3. Access via any IPFS gateway that supports DNSLink:
   ```
   https://yappr-yourdomain-com.ipns.dweb.link/
   ```

Or run your own gateway and configure your web server to proxy to it.

## Architecture

```
docker-compose.yml
├── ipfs (kubo)
│   ├── Stores pinned content
│   ├── P2P swarm on :4001
│   └── API on :5001 (localhost only)
│
└── publisher
    ├── Polls GitHub for changes
    ├── Builds Next.js app
    ├── Pins to IPFS
    └── Updates IPNS
```

## Ports

| Port | Service | Description |
|------|---------|-------------|
| 4001 | IPFS Swarm | P2P connections |
| 5001 | IPFS API | Internal API (localhost only) |

## Persistent Data

Data is stored in Docker volumes:
- `ipfs_data` - IPFS repository and keys
- `publisher_work` - Cloned repo and build cache

To reset everything:
```bash
docker compose down -v
```

## Troubleshooting

**Build fails:**
Check the publisher logs for errors:
```bash
docker logs yappr-publisher
```

**IPFS not connecting:**
Ensure port 4001 is accessible for swarm connections.

**Slow gateway access:**
The first access may be slow while content propagates through the IPFS network.
