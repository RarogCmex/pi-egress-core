import { ProxyRotator } from "../../dist/index.js";

const mode = process.argv[2] as "egress" | "legacy";
const stateFile = process.argv[3];
const origin = process.argv[4];
const pool = JSON.parse(process.argv[5]) as string[];
const action = process.argv[6] ?? "read";
const arg = process.argv[7];

const rotator = new ProxyRotator({ random: () => 0 });
if (mode === "egress") {
  rotator.attachSharedState(stateFile, {
    mode: "egress",
    origin,
    env: process.env,
  });
} else {
  rotator.attachSharedState(stateFile, {
    mode: "legacy",
    env: process.env,
    sharedProxyEnvVar: "TEST_SHARED_PROXY",
  });
}

rotator.setPool(pool);
const now = Date.now();

if (action === "quarantine" && arg) {
  rotator.markConnectFailed(arg, now);
} else if (action === "pin" && arg) {
  rotator.pinByDisplay(arg);
} else if (action === "avoid" && arg) {
  const [modelId, href] = arg.split("|");
  rotator.noteRequestTimeout(modelId, href, now);
}

const status = rotator.statusFor(now);
const pinnedBeforePick = rotator.pinnedHref();
const picked = rotator.pick(now, {
  rotationEnabled: true,
  modelId: action === "pick-model" ? arg : undefined,
});

console.log(
  JSON.stringify({
    status,
    picked,
    pinnedBeforePick,
    pinnedHref: rotator.pinnedHref(),
  }),
);
