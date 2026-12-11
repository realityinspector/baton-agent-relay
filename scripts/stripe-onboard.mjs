#!/usr/bin/env node
// Onboarding: pairs a Stripe customer + subscription with a freshly
// provisioned Baton private room + per-user token. Shells out to the
// already-authenticated `stripe` CLI (no new npm dependency) for the billing
// side; talks to the relay's own HTTP API for the room side.
//
// Assumes the Stripe product/meter/price already exist (this script does not
// create them — see the operator setup step for that).
//
// usage:
//   node scripts/stripe-onboard.mjs --email you@example.com --name "Acme Co" \
//     --relay https://baton-relay-live.fly.dev --price <stripe price id> \
//     [--stripe-project baton] [--power-key <X-Baton-Key value>]

import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync, chmodSync } from "node:fs";
import { homedir } from "node:os";

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith("--")) {
      const key = argv[i].slice(2);
      const val = argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[++i] : true;
      out[key] = val;
    }
  }
  return out;
}

function stripe(args, project) {
  const full = [...(project ? ["--project-name", project] : []), ...args, "--color=off", "-c"];
  const out = execFileSync("stripe", full, { encoding: "utf8" });
  return JSON.parse(out);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const email = args.email;
  const name = args.name;
  const relay = args.relay;
  const price = args.price;
  const project = args["stripe-project"];
  const powerKey = args["power-key"];

  if (!email || !relay || !price) {
    console.error(
      "usage: --email <email> --relay <relay base url> --price <stripe price id> [--name <display name>] [--stripe-project <name>] [--power-key <key>]",
    );
    process.exit(1);
  }

  console.log(`[onboard] creating Stripe customer for ${email}...`);
  const customer = stripe(["customers", "create", "--email", email, ...(name ? ["--name", name] : [])], project);
  console.log(`[onboard] customer ${customer.id}`);

  console.log(`[onboard] creating subscription on price ${price}...`);
  const sub = stripe(
    [
      "subscriptions",
      "create",
      "--customer",
      customer.id,
      "-d",
      `items[0][price]=${price}`,
      "--payment-behavior",
      "default_incomplete",
    ],
    project,
  );
  console.log(`[onboard] subscription ${sub.id} status=${sub.status}`);

  console.log(`[onboard] provisioning Baton room at ${relay}...`);
  const base = relay.replace(/\/+$/, "");
  const createHeaders = { "Content-Type": "application/json" };
  if (powerKey) createHeaders["X-Baton-Key"] = powerKey;
  const roomRes = await fetch(`${base}/?private=1`, { method: "POST", headers: createHeaders, body: "{}" });
  const room = await roomRes.json();
  if (!roomRes.ok) throw new Error(`room creation failed: ${JSON.stringify(room)}`);

  const tokenRes = await fetch(`${base}/r/${room.slug}/tokens`, {
    method: "POST",
    headers: { Authorization: `Bearer ${room.secret}`, "Content-Type": "application/json" },
    body: JSON.stringify({ label: name || email }),
  });
  const token = await tokenRes.json();
  if (!tokenRes.ok) throw new Error(`token mint failed: ${JSON.stringify(token)}`);

  const dir = `${homedir()}/.baton`;
  mkdirSync(dir, { recursive: true });
  const file = `${dir}/${room.slug}.env`;
  writeFileSync(
    file,
    [
      `# ${room.slug} — onboarded customer ${customer.id} (${email}). File-only, not printed in chat.`,
      `BATON_ROOM_URL=${base}/r/${room.slug}`,
      `BATON_MASTER_SECRET=${room.secret}`,
      `BATON_TOKEN_CUSTOMER=${token.token}`,
      `STRIPE_CUSTOMER_ID=${customer.id}`,
      `STRIPE_SUBSCRIPTION_ID=${sub.id}`,
      "",
    ].join("\n"),
  );
  chmodSync(file, 0o600);

  console.log(`[onboard] done. room=${room.slug} customer=${customer.id} subscription=${sub.id}`);
  console.log(`[onboard] creds saved to ${file} (not printed here)`);
}

main().catch((err) => {
  console.error("[onboard] fatal:", err.message || err);
  process.exit(1);
});
