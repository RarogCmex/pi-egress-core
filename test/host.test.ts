import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { normalizeOrigin, isPrivateOrLoopbackHost } from "../dist/index.js";

describe("normalizeOrigin", () => {
  it("normalizes scheme, lowercase host, and strips default ports", () => {
    assert.equal(normalizeOrigin("https://API.Groq.Com:443/openai/v1"), "https://api.groq.com");
    assert.equal(normalizeOrigin("http://Example.COM:80/v1"), "http://example.com");
    assert.equal(normalizeOrigin("http://Example.COM:8080/v1"), "http://example.com:8080");
    assert.equal(normalizeOrigin(new URL("https://integrate.api.nvidia.com:443/v1")), "https://integrate.api.nvidia.com");
    assert.equal(normalizeOrigin("https://[::1]:443/v1"), "https://[::1]");
    assert.equal(normalizeOrigin("http://[::1]:8080/v1"), "http://[::1]:8080");
  });

  it("preserves wildcard origin '*' after trimming", () => {
    assert.equal(normalizeOrigin("*"), "*");
    assert.equal(normalizeOrigin("  *  "), "*");
  });

  it("returns undefined for invalid, empty, schemeless, or non-http(s) origins", () => {
    assert.equal(normalizeOrigin(undefined), undefined);
    assert.equal(normalizeOrigin(null), undefined);
    assert.equal(normalizeOrigin(""), undefined);
    assert.equal(normalizeOrigin("   "), undefined);
    assert.equal(normalizeOrigin(12345), undefined);
    assert.equal(normalizeOrigin("api.groq.com"), undefined);
    assert.equal(normalizeOrigin("not a url"), undefined);
    assert.equal(normalizeOrigin("file:///etc/passwd"), undefined);
    assert.equal(normalizeOrigin("data:text/plain,hello"), undefined);
    assert.equal(normalizeOrigin("socks5://127.0.0.1:1080"), undefined);
  });
});

describe("isPrivateOrLoopbackHost", () => {
  it("matches localhost, *.localhost, and *.local hostnames", () => {
    for (const host of [
      "localhost",
      "LOCALHOST",
      "localhost.",
      "api.localhost",
      "printer.local",
      "My-Mac.LOCAL.",
      "local",
    ]) {
      assert.equal(isPrivateOrLoopbackHost(host), true, `expected ${host} to be private/loopback`);
    }
  });

  it("matches IPv4 loopback, unspecified, link-local, and RFC1918 ranges", () => {
    for (const host of [
      "127.0.0.1",
      "127.0.0.1:11434",
      "127.255.255.254",
      "0.0.0.0",
      "0.1.2.3",
      "10.0.0.1",
      "10.255.255.254",
      "172.16.0.1",
      "172.31.255.254",
      "192.168.0.1",
      "192.168.255.254",
      "169.254.169.254",
    ]) {
      assert.equal(isPrivateOrLoopbackHost(host), true, `expected ${host} to be private/loopback`);
    }
  });

  it("matches IPv6 loopback, unspecified, link-local, ULA, and IPv4-mapped private addresses", () => {
    for (const host of [
      "::1",
      "[::1]",
      "[::1]:8080",
      "::",
      "[::]",
      "fe80::1",
      "[fe80::1%eth0]",
      "febf::1",
      "fc00::1",
      "fd12:3456:789a::1",
      "[fd00::1]",
      "::ffff:127.0.0.1",
      "[::ffff:7f00:1]",
      "::ffff:10.0.0.1",
      "[::ffff:c0a8:0101]",
      "::ffff:172.16.0.1",
    ]) {
      assert.equal(isPrivateOrLoopbackHost(host), true, `expected ${host} to be private/loopback`);
    }
  });

  it("returns false for public hosts and edge-adjacent non-private ranges", () => {
    for (const host of [
      "",
      "   ",
      "api.groq.com",
      "integrate.api.nvidia.com",
      "localhost.example.com",
      "local.example.com",
      "8.8.8.8",
      "1.1.1.1",
      "11.0.0.1",
      "172.15.255.254",
      "172.32.0.1",
      "192.167.1.1",
      "192.169.0.1",
      "2606:4700:4700::1111",
      "::ffff:8.8.8.8",
      "[::ffff:0808:0808]",
      "fec0::1",
      "fe00::1",
    ]) {
      assert.equal(isPrivateOrLoopbackHost(host), false, `expected ${host} NOT to be private/loopback`);
    }
  });
});
