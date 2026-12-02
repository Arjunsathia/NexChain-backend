const WebSocket = require("ws");
const https = require("https");
const Order = require("../Models/Order");
const Alert = require("../Models/Alert");
const { processOrderExecution } = require("./orderExecutionService");
const cron = require("node-cron");
const db = require("../config/db");
const createThrottledLogger = require("../utils/throttledLog");

const logEngineError = createThrottledLogger("❌ [TRADING ] ");

/** Runs a scheduled DB job only while the database is up; failures are rate-limited in the log */
const dbJob = (name, fn) => async () => {
  if (!db.isDbReady()) return;
  try {
    await fn();
  } catch (err) {
    logEngineError(`${name} Error: ${err.message}`);
  }
};

// WebSocket ready states
const WS_OPEN = 1;
const WS_CLOSED = 3;

const { CORE_SYMBOLS } = require("../config/coins");

// Binance allows 1024 streams per connection; stay well below it so
// user-driven lookups can't knock out the whole price feed.
const MAX_TRACKED_SYMBOLS = 300;

// Price stream hosts, tried in order. binance.com refuses connections from the
// US (where Render runs); data-stream.binance.vision is Binance's market-data
// mirror, reachable there, with the same stream format. BINANCE_WS_URL, if set,
// is tried first.
const DEFAULT_WS_HOSTS = ["wss://data-stream.binance.vision", "wss://stream.binance.com:9443"];
const priceStreamHosts = (preferred = process.env.BINANCE_WS_URL) =>
  [...new Set([preferred, ...DEFAULT_WS_HOSTS].filter(Boolean).map((h) => h.replace(/\/+$/, "")))];

const PRICE_FRESHNESS_MS = 20000;
// A blocked host can accept the connection and then send nothing, which never
// fires "close". The handshake timeout covers hosts that hang while connecting;
// the watchdog restarts (on the next host) a feed that goes quiet this long.
const HANDSHAKE_TIMEOUT_MS = 10000;
const FEED_STALL_MS = 20000;
const WATCHDOG_INTERVAL_MS = 5000;
const MAX_ORDERS_PER_TICK = 500;
const EXPECTED_ERRORS = [
  "Price condition not met",
  "Stop price not reached",
  "Order already processed",
  "No holdings found for this coin",
];

class TradingEngine {
  constructor() {
    this.prices = {};
    this.ws = null;
    this.activeSymbols = new Set(); // Start empty to force sync on first run
    this.reconnectAttempts = 0;
    this.isProcessing = false;
  }

  start() {
    console.log("🚀 [TRADING ]  Initializing engine...");
    
    // 1. Initial subscription and DB sync
    this.syncWithDatabase().catch(err => console.error("❌ [TRADING ]  Sync Error:", err.message));

    // 2. Schedule regular DB syncs
    this.tasks = [];
    // Every job below is skipped while the database is down (db.js logs the outage once)
    this.tasks.push(cron.schedule("*/30 * * * * *", dbJob("Cron Sync", () => this.syncWithDatabase())));

    // 3. Schedule order execution check
    this.tasks.push(cron.schedule("*/5 * * * * *", dbJob("Execution", () => this.checkAndExecuteOrders())));

    // 4. Hourly portfolio snapshots for the performance chart
    this.tasks.push(cron.schedule("2 * * * *", dbJob("Snapshot", () => require("./equityService").snapshotAll())));

    // 5. Hourly purge of expired demo accounts and their data
    this.tasks.push(cron.schedule("17 * * * *", dbJob("Demo purge", async () => {
      const removed = await require("./demoService").purgeExpiredDemos();
      if (removed) console.log(`🧹 [TRADING ]  Purged ${removed} expired demo account(s)`);
    })));

    console.log("✅ [TRADING ]  Engine active and running.");
  }

  /** Stops cron jobs and the price socket (graceful shutdown) */
  stop() {
    (this.tasks || []).forEach((task) => task.stop());
    this.tasks = [];
    clearInterval(this.feedWatchdog);
    if (this.ws) {
      const ws = this.ws;
      this.ws = null; // tells the close handler not to reconnect
      ws.removeAllListeners();
      ws.terminate();
    }
  }

  async syncWithDatabase() {
    if (this.isSyncing) return;
    this.isSyncing = true;
    try {
      // Only the symbol list is needed, not every order and alert document
      const [orderCoins, alertCoins] = await Promise.all([
        Order.distinct("coin_symbol", { status: { $in: ["pending", "triggered"] } }),
        Alert.distinct("coin_symbol", { status: "active" }),
      ]);
      const toPair = (sym) => {
        const s = sym.toLowerCase();
        return s.endsWith("usdt") ? s : s + "usdt";
      };
      const dbSymbols = [...orderCoins, ...alertCoins].filter(Boolean).map(toPair);

      const currentSymbols = new Set([...CORE_SYMBOLS, ...dbSymbols]);

      // Check if any NEW symbols need to be tracked
      const newSymbols = [...currentSymbols].filter(s => !this.activeSymbols.has(s));

      if (newSymbols.length > 0) {
        console.log(`➕ [TRADING ]  Subscribing to ${newSymbols.length} new symbols...`);
        newSymbols.forEach(s => this.activeSymbols.add(s));
        
        // If WS is open, send SUBSCRIBE message instead of reconnecting
        if (this.ws && this.ws.readyState === WS_OPEN) {
          try {
            const params = newSymbols.map(s => `${s}@ticker`);
            this.ws.send(JSON.stringify({
              method: "SUBSCRIBE",
              params: params,
              id: Date.now()
            }));
          } catch (sendErr) {
            console.error("[TRADING ] 📡 Subscription send failed:", sendErr.message);
            this.connectWebSocket(); // Reconnect on failed send
          }
        } else {
          this.connectWebSocket();
        }
      }
    } catch (error) {
      logEngineError(`Sync Error: ${error.message}`);
    } finally {
      this.isSyncing = false;
    }
  }

  async ensureTracking(symbol) {
    if (!symbol) return;
    const s = symbol.toLowerCase();
    if (!this.activeSymbols.has(s)) {
      if (this.activeSymbols.size >= MAX_TRACKED_SYMBOLS) return;
      console.log(`[TRADING ] 🔍 Request to track ${s}`);
      this.activeSymbols.add(s) ;
      
      if (this.ws && this.ws.readyState === WS_OPEN) {
        try {
          console.log(`[TRADING ] 📡 Sending SUBSCRIBE for ${s}`);
          this.ws.send(JSON.stringify({
            method: "SUBSCRIBE",
            params: [`${s}@ticker`],
            id: Date.now()
          }));
        } catch (sendErr) {
          console.error("[TRADING ] 📡 Manual subscription send failed:", sendErr.message);
          this.connectWebSocket();
        }
      } else if (!this.ws || this.ws.readyState === WS_CLOSED) {
        // Only trigger connect if it's NOT currently connecting
        this.connectWebSocket();
      } else if (this.ws.readyState === 0) { // CONNECTING
        console.log(`[TRADING ] ⏳ Socket connecting... ${s} will be tracked once open.`);
      }
    }
  }

  /**
   * Robust price retrieval with REST fallback
   */
  async getPrice(symbol) {
    const s = symbol.toLowerCase();
    
    // 0. Special Case: USDT/USDT (Tether is always 1.0)
    if (s === "usdtusdt") return 1.0;

    // 1. Try WebSocket cache (Freshness: 10s)
    if (this.prices[s] && (Date.now() - this.prices[s].timestamp < 60000)) {
      return this.prices[s].price;
    }

    // 2. Try REST API Fallback
    // 2. Try REST API Fallback
    // console.debug(`[TRADING ] 🌐 Fetching REST fallback for ${s}`); 
    try {
      const price = await this.fetchPriceREST(s);
      if (price) {
        this.prices[s] = { price, timestamp: Date.now() };
        return price;
      } else {
        // console.warn(`[TRADING ] ⚠️ Binance REST returned null for ${s}`);
      }
    } catch {
      // console.error(`[TRADING ] ❌ REST Fallback Failed for ${s}:`, err.message);
    }
    return null;
  }

  /**
   * Wait for a price to become available
   */
  async waitForPrice(symbol, maxWaitMs = 5000) {
    const s = symbol.toLowerCase();
    this.ensureTracking(s);

    const start = Date.now();
    let announced = false;
    while (Date.now() - start < maxWaitMs) {
      const price = await this.getPrice(s);
      if (price) return price;

      if (!announced) {
        console.log(`[TRADING ] ⏳ Waiting for ${s} price...`);
        announced = true;
      }
      await new Promise(r => setTimeout(r, 200));
    }
    
    console.error(`[TRADING ] ❌ Timeout waiting for ${s}`);
    return null;
  }

  async fetchPriceREST(symbol) {
    const s = symbol.toUpperCase();
    // Try multiple endpoints to handle region-blocking (e.g. Render US servers blocked by Global Binance)
    const endpoints = [
      `https://api.binance.com/api/v3/ticker/price?symbol=${s}`,
      `https://api.binance.us/api/v3/ticker/price?symbol=${s}`,
      `https://data-api.binance.vision/api/v3/ticker/price?symbol=${s}`
    ];

    for (const url of endpoints) {
      try {
        const price = await this._performRequest(url);
        if (price) return price;
      } catch {
        // Continue to next endpoint if this one fails
      }
    }
    return null;
  }

  _performRequest(url) {
    return new Promise((resolve, reject) => {
      const req = https.get(url, { timeout: 2500 }, (res) => {
        let data = "";
        res.on("data", (chunk) => data += chunk);
        res.on("end", () => {
          try {
            if (res.statusCode !== 200) {
              reject(new Error(`Status ${res.statusCode}`));
              return;
            }
            const body = JSON.parse(data);
            if (body && body.price) {
              resolve(parseFloat(body.price));
            } else {
              resolve(null);
            }
          } catch {
            reject(new Error("Parse error"));
          }
        });
      });
      
      req.on("error", (err) => reject(err));
      req.on("timeout", () => {
        req.destroy();
        reject(new Error("Timeout"));
      });
    });
  }

  connectWebSocket() {
    if (this.ws) {
      // If already open or connecting, don't start a second one
      if (this.ws.readyState === 0 || this.ws.readyState === 1) {
        return;
      }
      this.ws.removeAllListeners();
      this.ws.terminate();
      this.ws = null;
    }

    if (this.activeSymbols.size === 0) return;

    const streams = [...this.activeSymbols].map(s => `${s}@ticker`).join("/");
    const hosts = priceStreamHosts();
    this.wsHostIndex = (this.wsHostIndex || 0) % hosts.length;
    const wsBase = hosts[this.wsHostIndex];
    const url = `${wsBase}/stream?streams=${streams}`;

    const socket = new WebSocket(url, { handshakeTimeout: HANDSHAKE_TIMEOUT_MS });
    this.ws = socket;
    // A host that closes before sending any price (blocked, refused), or goes
    // quiet, is skipped on the next attempt; one that just dropped is kept.
    let receivedData = false;
    let stalled = false;
    let lastDataAt = Date.now();

    clearInterval(this.feedWatchdog);
    const watchdog = setInterval(() => {
      if (Date.now() - lastDataAt < FEED_STALL_MS) return;
      stalled = true;
      clearInterval(watchdog);
      console.log(`[TRADING ] ⏱️  No prices from ${wsBase} for ${FEED_STALL_MS / 1000}s; restarting the feed`);
      socket.terminate(); // fires "close", which reconnects
    }, WATCHDOG_INTERVAL_MS);
    watchdog.unref?.();
    this.feedWatchdog = watchdog;

    this.ws.on("open", () => {
      this.reconnectAttempts = 0;
    });

    const alertService = require("./alertService");

    this.ws.on("message", (data) => {
      lastDataAt = Date.now();
      if (!receivedData) {
        receivedData = true;
        console.log(`📡 [TRADING ]  Price feed connected via ${wsBase}`);
      }
      try {
        const msg = JSON.parse(data.toString());
        if (msg.stream && msg.data) {
          const symbol = msg.data.s.toLowerCase();
          const price = parseFloat(msg.data.c);
          
          this.prices[symbol] = {
            price,
            timestamp: Date.now()
          };

          // CHECK ALERTS
          alertService.processPriceUpdate(symbol, price);
        }
      } catch { /* silent */ }
    });

    this.ws.on("error", (err) => {
      console.error("[TRADING ] ⚠️ WebSocket Error:", err.message);
    });

    this.ws.on("close", () => {
      clearInterval(watchdog);
      // Avoid log spam if we closed it ourselves via sync
      if (this.ws === null) return;

      if ((!receivedData || stalled) && hosts.length > 1) {
        this.wsHostIndex = (this.wsHostIndex + 1) % hosts.length;
        console.log(`[TRADING ] ↪️  No prices from ${wsBase}; trying ${hosts[this.wsHostIndex]} next`);
      }

      // Never give up: without the feed, prices go stale and orders stop filling.
      // Exponential backoff capped at 30s, with jitter to avoid reconnect bursts.
      const delay =
        Math.min(30000, 2000 * Math.pow(2, this.reconnectAttempts)) + Math.random() * 1000;
      this.reconnectAttempts++;
      console.log(`[TRADING ] 🔌 WebSocket Closed. Reconnecting in ${Math.round(delay / 1000)}s...`);
      setTimeout(() => this.connectWebSocket(), delay);
    });
  }

  async checkAndExecuteOrders() {
    if (this.isProcessing) return;
    this.isProcessing = true;

    try {
      // Only coins with a fresh price can fill, so only load their orders,
      // oldest first, so no order starves behind a growing backlog.
      const freshSymbols = Object.entries(this.prices)
        .filter(([, p]) => Date.now() - p.timestamp < PRICE_FRESHNESS_MS)
        .map(([pair]) => pair.replace(/usdt$/, ""));
      if (freshSymbols.length === 0) return;

      const activeOrders = await Order.find({
        status: { $in: ["pending", "triggered"] },
        coin_symbol: { $in: [...freshSymbols, ...freshSymbols.map((s) => s.toUpperCase())] },
      })
        .sort({ createdAt: 1 })
        .limit(MAX_ORDERS_PER_TICK);

      // Process in chunks of 10. Each fill claims its order inside a transaction,
      // so OCO legs in the same chunk can't both fill.
      const CHUNK_SIZE = 10;
      for (let i = 0; i < activeOrders.length; i += CHUNK_SIZE) {
        const chunk = activeOrders.slice(i, i + CHUNK_SIZE);
        await Promise.all(chunk.map(order => this.processSingleOrder(order)));
      }

    } catch (error) {
      logEngineError(`Loop Error: ${error.message}`);
    } finally {
      this.isProcessing = false;
    }
  }

  async processSingleOrder(order) {
    if (!order.coin_symbol) return;
    const symbol = order.coin_symbol.toLowerCase() + "usdt";
    const priceData = this.prices[symbol];

    if (!priceData) return;

    const isFresh = (Date.now() - priceData.timestamp) < PRICE_FRESHNESS_MS;
    if (!isFresh) return;

    const currentPrice = priceData.price;

    try {
      // processOrderExecution is now robust but we catch internal errors here to not stop the loop
      await processOrderExecution(order, currentPrice);
    } catch (error) {
      // Ignore common non-errors (failed orders are already marked by the service)
      if (!EXPECTED_ERRORS.includes(error.message) && !error.message?.startsWith("Insufficient")) {
        console.error(`[Trading Engine] ❌ Execution Error (${order._id}):`, error.message);
      }
    }
  }
}

const engine = new TradingEngine();
module.exports = engine;
module.exports.priceStreamHosts = priceStreamHosts;
