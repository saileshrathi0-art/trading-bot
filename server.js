const express = require("express");
const axios = require("axios");
const cors = require("cors");
const fs = require("fs");

const app = express();
app.use(cors());

// ===== CONFIG =====
let balance = 100000;
let trades = [];
let activeTrades = [];
let botRunning = true;

const RISK = 0.01;
const MAX_TRADES = 3;

let lastTradeTime = {};
const COOLDOWN = 60000;

// ===== MARKET TIME =====
function isMarketOpen() {
    let now = new Date();
    let mins = now.getHours() * 60 + now.getMinutes();

    let open = 9 * 60 + 15;
    let close = 15 * 60 + 30;

    return mins >= open && mins <= close;
}

// ===== NSE MOVERS =====
async function getTopMovers() {
    try {
        const res = await axios.get(
            "https://www.nseindia.com/api/equity-stockIndices?index=NIFTY%2050",
            { headers: { "User-Agent": "Mozilla/5.0" } }
        );

        let stocks = res.data.data;
        stocks.sort((a, b) => Math.abs(b.pChange) - Math.abs(a.pChange));

        return stocks.slice(0, 6).map(s => s.symbol);
    } catch {
        return [];
    }
}

// ===== PRICE =====
async function getPrice(symbol) {
    try {
        const res = await axios.get(
            `https://priceapi.moneycontrol.com/pricefeed/nse/equitycash/${symbol}`
        );
        return res.data.data.pricecurrent;
    } catch {
        return null;
    }
}

// ===== EMA =====
function EMA(arr, period) {
    let k = 2 / (period + 1);
    let ema = arr[0];

    for (let i = 1; i < arr.length; i++) {
        ema = arr[i] * k + ema * (1 - k);
    }

    return ema;
}

// ===== LOGGING =====
function logTrade(trade) {
    let file = "trades.json";
    let data = [];

    try {
        data = JSON.parse(fs.readFileSync(file));
    } catch {
        data = [];
    }

    data.push(trade);
    fs.writeFileSync(file, JSON.stringify(data, null, 2));
}

function logCSV(trade) {
    let line = `${trade.time},${trade.stock},${trade.type},${trade.entry},${trade.exit},${trade.pnl}\n`;
    fs.appendFileSync("trades.csv", line);
}

// ===== ANALYSIS =====
async function analyze(symbol) {

    let prices = [];

    for (let i = 0; i < 12; i++) {
        let p = await getPrice(symbol);
        if (p) prices.push(p);
    }

    if (prices.length < 8) return null;

    let ema5 = EMA(prices, 5);
    let ema9 = EMA(prices, 9);
    let ema20 = EMA(prices, 20);

    let last = prices[prices.length - 1];

    let high = Math.max(...prices.slice(-5));
    let low = Math.min(...prices.slice(-5));

    let trend = Math.abs(ema9 - ema20);
    let volatility = high - low;

    if (trend < 0.3) return null;
    if (volatility < 1) return null;

    if (lastTradeTime[symbol] && Date.now() - lastTradeTime[symbol] < COOLDOWN) {
        return null;
    }

    if (ema5 > ema9 && ema9 > ema20 && last > high - 0.2) {
        return { symbol, type: "BUY", price: last, score: trend + volatility };
    }

    if (ema5 < ema9 && ema9 < ema20 && last < low + 0.2) {
        return { symbol, type: "SELL", price: last, score: trend + volatility };
    }

    return null;
}

// ===== POSITION =====
function getQty(price) {
    let riskAmount = balance * RISK;
    return Math.max(1, Math.floor(riskAmount / 3));
}

// ===== ENTRY =====
function enterTrade(data) {

    if (activeTrades.length >= MAX_TRADES) return;
    if (activeTrades.some(t => t.stock === data.symbol)) return;

    let entryPrice = data.price + (Math.random() * 0.5 - 0.25); // slippage

    let qty = getQty(entryPrice);

    let trade = {
        stock: data.symbol,
        type: data.type,
        entry: entryPrice,
        qty,
        sl: data.type === "BUY" ? entryPrice - 3 : entryPrice + 3,
        target: data.type === "BUY" ? entryPrice + 9 : entryPrice - 9
    };

    activeTrades.push(trade);
    lastTradeTime[data.symbol] = Date.now();

    console.log("🚀 ENTRY:", trade);
}

// ===== TRAILING =====
function trailSL(trade, price) {

    if (trade.type === "BUY") {
        let move = price - trade.entry;
        if (move > 3) trade.sl = Math.max(trade.sl, trade.entry);
        if (move > 6) trade.sl = Math.max(trade.sl, price - 2);
    }

    if (trade.type === "SELL") {
        let move = trade.entry - price;
        if (move > 3) trade.sl = Math.min(trade.sl, trade.entry);
        if (move > 6) trade.sl = Math.min(trade.sl, price + 2);
    }
}

// ===== EXIT =====
async function manageTrades() {

    for (let t of [...activeTrades]) {

        let price = await getPrice(t.stock);
        if (!price) continue;

        trailSL(t, price);

        let pnl = 0;

        if (t.type === "BUY") {
            pnl = (price - t.entry) * t.qty;
        } else {
            pnl = (t.entry - price) * t.qty;
        }

        if (
            (t.type === "BUY" && (price <= t.sl || price >= t.target)) ||
            (t.type === "SELL" && (price >= t.sl || price <= t.target))
        ) {

            pnl -= 20; // brokerage simulation

            balance += pnl;

            let record = {
                stock: t.stock,
                type: t.type,
                entry: t.entry,
                exit: price,
                qty: t.qty,
                pnl,
                time: new Date().toLocaleString()
            };

            trades.push(record);
            logTrade(record);
            logCSV(record);

            activeTrades = activeTrades.filter(x => x !== t);

            console.log("EXIT:", pnl);
        }
    }
}

// ===== LOOP =====
setInterval(async () => {

    if (!botRunning) return;

    if (!isMarketOpen()) {
        console.log("Market Closed");
        return;
    }

    let movers = await getTopMovers();

    let signals = [];

    for (let s of movers) {
        let res = await analyze(s);
        if (res) signals.push(res);
    }

    signals.sort((a, b) => b.score - a.score);

    let best = signals.slice(0, 2);

    for (let s of best) {
        enterTrade(s);
    }

    await manageTrades();

    console.log("Balance:", balance);
    console.log("Active:", activeTrades.length);
    console.log("-----------");

}, 3000);

// ===== API =====
app.get("/status", (req, res) => {
    res.json({ balance, activeTrades, trades });
});

app.get("/start", (req, res) => {
    botRunning = true;
    res.send("Started");
});

app.get("/stop", (req, res) => {
    botRunning = false;
    res.send("Stopped");
});

// ===== SERVER =====
app.listen(3000, () => console.log("Server started"));