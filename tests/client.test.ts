import test from "node:test";
import assert from "node:assert/strict";

import type { IntermarcheConfig } from "../src/config.js";
import { IntermarcheClient } from "../src/intermarche/client.js";
import type { BrowserPort, FetchResponse } from "../src/types.js";

const baseConfig: IntermarcheConfig = {
  chromeProfileDir: "/tmp/test",
  chromePort: 9222,
  headless: false,
  autoLaunch: false,
  catalogId: "641",
  minIntervalMs: 0,
  jitterMs: 0,
  maxRetries: 0,
  backoffBaseMs: 0,
  cdpTimeoutMs: 1000,
};

class FakeBrowser implements BrowserPort {
  calls: Array<{ url: string; method: string; body?: string; headers?: Record<string, string> }> = [];
  quantity = 1;
  acceptSubstitution = true;
  tabUrl = "https://www.intermarche.com/drive-catalogue";
  /** Mirrors the site's persisted flag for a logged-in customer's basket. */
  accountCart = false;
  /** Makes the anonymous route reject the basket id, as it does for a logged-in customer. */
  anonymousRouteRejects = false;

  async status() {
    return { connected: true, url: this.tabUrl, title: "Intermarché" };
  }

  async evaluate<T>(expression: string): Promise<T> {
    if (expression === "navigator.userAgent") return "Test Browser" as T;
    if (expression.includes("itm_device_id")) {
      return { deviceFp: "device-test", sessionId: "session-test" } as T;
    }
    if (expression.includes("url:location.href")) {
      return {
        url: this.tabUrl,
        title: "Intermarché",
        session: {
          "itm-cart-id": "cart-1",
          "itm-delivery-mode": "DRIVE",
          "itm-store": JSON.stringify({ reference: "10686", catalogId: "641" }),
        },
        local: this.accountCart
          ? { "persist:cart": JSON.stringify({ basketId: '"cart-1"', isLastCartConnected: "true" }) }
          : {},
      } as T;
    }
    throw new Error(`Unexpected evaluate: ${expression}`);
  }

  async fetch(
    _base: string,
    url: string,
    options: { method?: string; headers?: Record<string, string>; body?: string } = {},
  ): Promise<FetchResponse> {
    const method = options.method ?? "GET";
    this.calls.push({ url, method, body: options.body, headers: options.headers });
    if (url.includes("byKeywordAndCategory")) {
      return response({
        produits: [
          {
            itemId: "P1",
            idProduit: "EAN1",
            libelle: "Orangina",
            marque: "Orangina",
            prix: 1.9,
            stock: 12,
            dispoCataloguePdv: true,
            tracking: { code: "tracking-1" },
          },
        ],
      });
    }
    if (this.anonymousRouteRejects && url.includes("/panier/v1/")) {
      return response({ errors: [{ code: "UNKNOWN_CART_ID" }] }, 404);
    }
    const payload = JSON.parse(options.body ?? "{}") as {
      events: Array<{ type: string; itemId?: string; quantity?: number; acceptSubstitution?: boolean }>;
    };
    for (const event of payload.events) {
      if (event.type === "QUANTITY" && event.itemId === "P1") {
        // The account route adds the event's quantity; the anonymous route replaces it.
        this.quantity = url.includes("/cart/v2/") ? this.quantity + (event.quantity ?? 0) : event.quantity ?? 0;
      }
      if (event.type === "PRODUCT_SUBSTITUTION" && event.itemId === "P1") {
        this.acceptSubstitution = event.acceptSubstitution ?? false;
      }
    }
    return response({
      id: "cart-1",
      synchronizeDateTime: new Date().toISOString(),
      amount: this.quantity * 1.9,
      itemsNumber: this.quantity,
      carts:
        this.quantity === 0
          ? []
          : [
              {
                catalog: "PDV",
                amount: this.quantity * 1.9,
                itemsNumber: this.quantity,
                items: [
                  {
                    id: "P1",
                    quantity: this.quantity,
                    amount: this.quantity * 1.9,
                    acceptSubstitution: this.acceptSubstitution,
                    item: { itemId: "P1", idProduit: "EAN1", libelle: "Orangina", marque: "Orangina", prix: 1.9 },
                  },
                ],
              },
            ],
    });
  }

  async close() {}
}

test("search sends the current v4 product request with browser identifiers", async () => {
  const browser = new FakeBrowser();
  const client = new IntermarcheClient(baseConfig, browser);
  const products = await client.searchProducts("orangina", { pageSize: 3 });
  assert.equal(products[0].id, "P1");
  assert.match(browser.calls[0].url, /\/produits\/v4\/pdvs\/10686\/products\/byKeywordAndCategory$/);
  const payload = JSON.parse(browser.calls[0].body!);
  assert.deepEqual(payload, {
    keyword: "orangina",
    page: 1,
    size: 3,
    filtres: [],
    tri: "pertinence",
    ordreTri: null,
    catalog: ["PDV"],
  });
  assert.equal(browser.calls[0].headers?.["x-itm-device-fp"], "device-test");
});

test("add sends absolute quantity and explicit substitution events", async () => {
  const browser = new FakeBrowser();
  const client = new IntermarcheClient(baseConfig, browser);
  const cart = await client.addToCart("P1", 2, false);
  assert.equal(cart.quantityTotal, 3);
  const write = browser.calls.at(-1);
  assert.ok(write);
  const payload = JSON.parse(write.body!) as { events: Array<Record<string, unknown>> };
  assert.equal(payload.events[0].type, "QUANTITY");
  assert.equal(payload.events[0].quantity, 3);
  assert.equal(payload.events[0].trackingCode, undefined);
  assert.equal(payload.events[1].type, "PRODUCT_SUBSTITUTION");
  assert.equal(payload.events[1].acceptSubstitution, false);
});

test("concurrent cart mutations serialize the full read-modify-write cycle", async () => {
  const browser = new FakeBrowser();
  const client = new IntermarcheClient(baseConfig, browser);
  const [first, second] = await Promise.all([
    client.addToCart("P1", 2, false),
    client.addToCart("P1", 2, false),
  ]);
  assert.equal(first.quantityTotal, 3);
  assert.equal(second.quantityTotal, 5);
  assert.equal(browser.quantity, 5);
});

test("browserStatus flags a real DataDome challenge page", async () => {
  const browser = new FakeBrowser();
  browser.tabUrl = "https://geo.captcha-delivery.com/captcha/?initialCid=cid&hash=abc";
  const client = new IntermarcheClient(baseConfig, browser);
  const status = await client.browserStatus();
  assert.equal(
    status.actionRequired,
    "Résous le challenge DataDome dans l'unique onglet Chromium.",
  );
});

test("browserStatus does not flag lookalike hosts or query-string mentions", async () => {
  for (const tabUrl of [
    "https://captcha-delivery.com.evil.example/",
    "https://www.intermarche.com/drive-catalogue?u=geo.captcha-delivery.com",
    "https://evil.example/?redirect=https%3A%2F%2Fgeo.captcha-delivery.com%2Fcaptcha",
  ]) {
    const browser = new FakeBrowser();
    browser.tabUrl = tabUrl;
    const client = new IntermarcheClient(baseConfig, browser);
    const status = await client.browserStatus();
    assert.notEqual(
      status.actionRequired,
      "Résous le challenge DataDome dans l'unique onglet Chromium.",
      `tabUrl ${tabUrl} must not be treated as a DataDome challenge`,
    );
  }
});

test("searchProducts throws on a real DataDome challenge but runs on lookalike hosts", async () => {
  const challenge = new FakeBrowser();
  challenge.tabUrl = "https://geo.captcha-delivery.com/captcha/?initialCid=cid";
  const challengeClient = new IntermarcheClient(baseConfig, challenge);
  await assert.rejects(() => challengeClient.searchProducts("orangina"), /DataDome/);

  const apex = new FakeBrowser();
  apex.tabUrl = "https://captcha-delivery.com/challenge";
  const apexClient = new IntermarcheClient(baseConfig, apex);
  await assert.rejects(() => apexClient.searchProducts("orangina"), /DataDome/);

  const lookalike = new FakeBrowser();
  lookalike.tabUrl = "https://captcha-delivery.com.evil.example/";
  const lookalikeClient = new IntermarcheClient(baseConfig, lookalike);
  const products = await lookalikeClient.searchProducts("orangina");
  assert.equal(products[0].id, "P1");
});

function response(body: unknown, status = 200): FetchResponse {
  const text = JSON.stringify(body);
  return { status, ok: status < 400, statusText: status < 400 ? "OK" : "Error", text: () => text, json: () => body };
}

test("a logged-in customer's basket uses the account cart route", async () => {
  const browser = new FakeBrowser();
  browser.accountCart = true;
  const client = new IntermarcheClient(baseConfig, browser);
  const cart = await client.addToCart("P1", 1, false);
  assert.equal(cart.quantityTotal, 2);
  const [read, write, substitution] = browser.calls;
  assert.equal(browser.calls.length, 3);
  assert.deepEqual(
    JSON.parse(substitution.body!).events.map((event: { type: string; acceptSubstitution?: boolean }) => [event.type, event.acceptSubstitution]),
    [["PRODUCT_SUBSTITUTION", false]],
  );
  assert.equal(read.method, "PATCH");
  assert.match(read.url, /\/cart\/v2\/carts\/cart-1\?actions=BENEFITS&actions=ANIMATIONS&actions=MEAL_VOUCHERS&storeId=10686$/);
  assert.equal(write.method, "PATCH");
  assert.equal(write.url, read.url);
  assert.equal(write.headers?.["x-oauth"], "true");
  assert.equal(write.headers?.["x-service-name"], "cart");
  assert.equal(JSON.parse(write.body!).events[0].quantity, 1);
  assert.deepEqual(
    JSON.parse(write.body!).events.map((event: { type: string; acceptSubstitution?: boolean }) => [event.type, event.acceptSubstitution]),
    [["QUANTITY", false]],
  );
  assert.equal(cart.items[0].acceptSubstitution, false);
});

test("the account cart route receives quantity differences, not absolute quantities", async () => {
  const browser = new FakeBrowser();
  browser.accountCart = true;
  browser.quantity = 4;
  const client = new IntermarcheClient(baseConfig, browser);
  assert.equal((await client.setQuantity("P1", 1)).quantityTotal, 1);
  assert.equal(JSON.parse(browser.calls.at(-1)!.body!).events[0].quantity, -3);
  assert.equal((await client.addToCart("P1", 2, true)).quantityTotal, 3);
  assert.equal(JSON.parse(browser.calls.at(-1)!.body!).events[0].quantity, 2);
  const before = browser.calls.length;
  assert.equal((await client.setQuantity("P1", 3)).quantityTotal, 3);
  assert.equal(browser.calls.length, before + 1, "an unchanged quantity sends no write");
  assert.equal((await client.removeFromCart("P1")).quantityTotal, 0);
  assert.equal(JSON.parse(browser.calls.at(-1)!.body!).events[0].quantity, -3);
});

test("falls back to the account cart route when the anonymous route rejects the basket id", async () => {
  const browser = new FakeBrowser();
  browser.anonymousRouteRejects = true;
  const client = new IntermarcheClient(baseConfig, browser);
  const cart = await client.getCart();
  assert.equal(cart.quantityTotal, 1);
  assert.match(browser.calls[0].url, /\/panier\/v1\//);
  assert.match(browser.calls[1].url, /\/cart\/v2\/carts\/cart-1\?/);
  await client.getCart();
  assert.equal(browser.calls.length, 3, "the anonymous route is not tried again");
});
