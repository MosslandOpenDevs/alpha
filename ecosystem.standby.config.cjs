// The standby stays registered while the primary and the scheduled jobs change
// releases. Both web processes run next start from a complete release.
const os = require("node:os");
const path = require("node:path");
const { isIPv4 } = require("node:net");
const release = path.resolve(process.env.ALPHA_WEB_RELEASE || __dirname);
const primary = require(path.join(release, "ecosystem.config.cjs")).apps.find(
  (app) => app.name === "alpha-web"
);
const host = process.env.ALPHA_STANDBY_HOST ||
  os.networkInterfaces().tailscale0?.find((nic) => nic.family === "IPv4")?.address ||
  "127.0.0.1";
if (!isIPv4(host) || host === "0.0.0.0") {
  throw new Error("ALPHA_STANDBY_HOST must specify an IPv4 interface address");
}

module.exports = {
  apps: [{
    name: "alpha-web-standby",
    cwd: release,
    script: primary.script,
    args: ["start", "-p", "6901", "-H", host],
    env: { ...primary.env, PORT: "6901", ALPHA_STANDBY_HOST: host },
    instances: 1,
    exec_mode: "fork",
    max_memory_restart: primary.max_memory_restart,
    kill_timeout: 90000,
    autorestart: true,
    watch: false,
  }],
};
