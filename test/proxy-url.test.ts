import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  interpolateEnvValue,
  maskProxy,
  normalizeProxyScheme,
  parseProxyList,
  parseProxyUrl,
  redactProxyCredentials,
} from "../dist/index.js";

describe("normalizeProxyScheme", () => {
  it("normalizes socks5h and socks to socks5 while preserving colon presence and lowercasing", () => {
    assert.equal(normalizeProxyScheme("socks5h"), "socks5");
    assert.equal(normalizeProxyScheme("socks5h:"), "socks5:");
    assert.equal(normalizeProxyScheme("SOCKS5H:"), "socks5:");
    assert.equal(normalizeProxyScheme("socks"), "socks5");
    assert.equal(normalizeProxyScheme("socks:"), "socks5:");
    assert.equal(normalizeProxyScheme("HTTP:"), "http:");
    assert.equal(normalizeProxyScheme("https"), "https");
  });
});

describe("redactProxyCredentials", () => {
  it("strips userinfo from URLs and standalone credential tokens", () => {
    assert.equal(
      redactProxyCredentials("connect ECONNREFUSED http://user:secret@1.2.3.4:8080"),
      "connect ECONNREFUSED http://1.2.3.4:8080",
    );
    const red = redactProxyCredentials("boom u:p%40ss@1.2.3.4:80 tail");
    assert.equal(red.includes("u:p"), false);
    assert.equal(red.includes("1.2.3.4:80"), true);
    assert.equal(redactProxyCredentials("plain text without creds"), "plain text without creds");
  });
});

describe("maskProxy", () => {
  it("returns host:port display identity without userinfo, path, query, or hash", () => {
    assert.equal(maskProxy("http://user:secret@1.2.3.4:8080"), "1.2.3.4:8080");
    assert.equal(maskProxy("https://user:p%40ssw0rd@proxy.example.com:10001/x?q=1#f"), "proxy.example.com:10001");
    assert.equal(maskProxy("http://1.2.3.4:8080/"), "1.2.3.4:8080");
    assert.equal(maskProxy(new URL("http://u:p@host.example:3128")), "host.example:3128");
    assert.equal(maskProxy("http://user:pass@proxy.example:80"), "proxy.example");
    assert.equal(maskProxy("https://user:pass@proxy.example:443"), "proxy.example");
    assert.equal(maskProxy("socks5://user:pass@1.2.3.4:1080"), "1.2.3.4:1080");
    assert.equal(maskProxy("proxy.example.com:8080"), "proxy.example.com:8080");
    assert.equal(maskProxy("u:p@proxy.example.com:8080"), "proxy.example.com:8080");
  });

  it("never throws or leaks userinfo on malformed inputs", () => {
    for (const raw of ["not a url u:secret@1.2.3.4:80", "http://a:b@h:1", "socks5://x%40y:z@h:1080"]) {
      const masked = maskProxy(raw);
      assert.equal(masked.includes("@"), false, `unexpected @ in ${masked}`);
      assert.equal(masked.includes("secret"), false);
      assert.ok(masked.length > 0);
    }
  });
});

describe("parseProxyUrl", () => {
  it("normalizes scheme-less values to http:// and normalizes socks5h:// and socks:// to socks5://", () => {
    const bare = parseProxyUrl("1.2.3.4:8080");
    assert.equal(bare.error, undefined);
    assert.equal(bare.href, "http://1.2.3.4:8080/");
    assert.equal(bare.display, "1.2.3.4:8080");
    assert.equal(bare.url?.href, "http://1.2.3.4:8080/");

    const withCreds = parseProxyUrl("https://user:secret@proxy.example:443");
    assert.equal(withCreds.error, undefined);
    assert.equal(withCreds.href, "https://user:secret@proxy.example/");
    assert.equal(withCreds.display, "proxy.example");

    const socks5h = parseProxyUrl("socks5h://user:secret@exit.example:1080");
    assert.equal(socks5h.error, undefined);
    assert.equal(socks5h.href, "socks5://user:secret@exit.example:1080");
    assert.equal(socks5h.display, "exit.example:1080");

    const socks = parseProxyUrl("socks://user:secret@exit.example:1080");
    assert.equal(socks.error, undefined);
    assert.equal(socks.href, "socks5://user:secret@exit.example:1080");
    assert.equal(socks.display, "exit.example:1080");
  });

  it("rejects unsupported schemes and invalid URLs with redacted error messages", () => {
    for (const bad of ["socks4://user:secret@1.2.3.4:1080", "ftp://user:secret@1.2.3.4:21"]) {
      const parsed = parseProxyUrl(bad);
      assert.equal(parsed.href, undefined);
      assert.equal(parsed.url, undefined);
      assert.ok(parsed.error, `expected error for ${bad}`);
      assert.equal(parsed.error.includes("secret"), false);
      assert.equal(parsed.error.includes("user:"), false);
      const scheme = bad.split("://")[0];
      assert.ok(parsed.error.includes(scheme), `expected scheme ${scheme} in ${parsed.error}`);
    }

    for (const bad of ["", "   ", undefined, "ht tp://user:secret@bad", "http://user:secret@", "http://"]) {
      const parsed = parseProxyUrl(bad);
      assert.equal(parsed.href, undefined);
      assert.ok(parsed.error);
      assert.equal(parsed.error.includes("secret"), false);
    }
  });
});

describe("interpolateEnvValue", () => {
  it("supports $ENV, ${ENV}, and $$ literal escaping", () => {
    const env = { USER: "alice", PASS: "s3cr3t", HOST: "10.0.0.1" };
    assert.equal(interpolateEnvValue("http://$USER:$PASS@$HOST:8080", env), "http://alice:s3cr3t@10.0.0.1:8080");
    assert.equal(interpolateEnvValue("http://${USER}:${PASS}@${HOST}:8080", env), "http://alice:s3cr3t@10.0.0.1:8080");
    assert.equal(interpolateEnvValue("http://a:p$$word@$HOST:8080", env), "http://a:p$word@10.0.0.1:8080");
    assert.equal(interpolateEnvValue("$$USER", env), "$USER");
    assert.equal(interpolateEnvValue("http://$MISSING@1.2.3.4:80", env), undefined);
    assert.equal(interpolateEnvValue("http://${UNCLOSED", env), undefined);
    assert.equal(interpolateEnvValue("http://$", env), undefined);
  });
});

describe("parseProxyList", () => {
  it("parses strings or arrays, interpolates env, deduplicates by display identity preserving order, and redacts errors", () => {
    const result = parseProxyList(
      [
        "http://u1:secret1@1.2.3.4:8080",
        "1.2.3.4:8080",
        "socks5h://u2:secret2@5.6.7.8:1080",
        "socks://u3:secret3@5.6.7.8:1080",
        "http://$USER:$PASS@9.9.9.9:3128",
        "http://u4:secret4@$MISSING:8080",
        "socks4://u5:secret5@2.2.2.2:1080",
      ],
      { env: { USER: "bob", PASS: "pw" } },
    );

    assert.deepEqual(result.displays, ["1.2.3.4:8080", "5.6.7.8:1080", "9.9.9.9:3128"]);
    assert.deepEqual(result.hrefs, [
      "http://u1:secret1@1.2.3.4:8080/",
      "socks5://u2:secret2@5.6.7.8:1080",
      "http://bob:pw@9.9.9.9:3128/",
    ]);
    assert.equal(result.endpoints.length, 3);
    assert.equal(result.unresolved.length, 1);
    assert.equal(result.unresolved[0].includes("secret4"), false);
    assert.equal(result.unresolved[0].includes("MISSING"), true);
    assert.equal(result.errors.length, 1);
    assert.equal(result.errors[0].includes("socks4"), true);
    assert.equal(result.errors[0].includes("secret5"), false);

    // Comma-separated string input
    const inline = parseProxyList("1.2.3.4:8080, , socks5://5.6.7.8:1080, http://1.2.3.4:8080");
    assert.deepEqual(inline.displays, ["1.2.3.4:8080", "5.6.7.8:1080"]);
    assert.deepEqual(inline.hrefs, ["http://1.2.3.4:8080/", "socks5://5.6.7.8:1080"]);
  });
});
