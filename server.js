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
let botRunning = false;

const RISK = 0.01;
const MAX_TRADES = 3;

let lastTradeTime = {};
const COOLDOWN = 60000;

// ===== FILE INIT =====
if (!fs.existsSync("trades.json")) {
    fs.writeFileSync("trades.json", "[]");
}

if (!fs.existsSync("trades.csv")) {
    fs.writeFileSync("trades.csv", "time,stock,type,entry,exit,pnl\n");
}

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

        return stocks.slice(0, 5).map(s => s.symbol);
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
    let data = JSON.parse(fs.readFileSync("trades.json"));
    data.push(trade);
    fs.writeFileSync("trades.json", JSON.stringify(data, null, 2));

    let line = `${trade.time},${trade.stock},${trade.type},${trade.entry},${trade.exit},${trade.pnl}\n`;
    fs.appendFileSync("trades.csv", line);
}

// ===== ANALYSIS =====
async function analyze(symbol) {
    let prices = [];

    for (let i = 0; i < 10; i++) {
        let p = await getPrice(symbol);
        if (p) prices.push(p);
    }

    if (prices.length < 6) return null;

    let ema5 = EMA(prices, 5);
    let ema9 = EMA(prices, 9);
    let ema20 = EMA(prices, 20);

    let last = prices[prices.length - 1];

    let high = Math.max(...prices.slice(-5));
    let low = Math.min(...prices.slice(-5));

    if (ema5 > ema9 && ema9 > ema20 && last > high - 0.2) {
        return { symbol, type: "BUY", price: last };
    }

    if (ema5 < ema9 && ema9 < ema20 && last < low + 0.2) {
        return { symbol, type: "SELL", price: last };
    }

    return null;
}

// ===== POSITION SIZE =====
function getQty(price) {
    let riskAmount = balance * RISK;
    return Math.max(1, Math.floor(riskAmount / 5));
}

// ===== ENTRY =====
function enterTrade(data) {

    if (activeTrades.length >= MAX_TRADES) return;
    if (activeTrades.some(t => t.stock === data.symbol)) return;

    let entry = data.price;
    let qty = getQty(entry);

    let trade = {
        stock: data.symbol,
        type: data.type,
        entry,
        qty,
        sl: data.type === "BUY" ? entry - 3 : entry + 3,
        target: data.type === "BUY" ? entry + 6 : entry - 6
    };

    activeTrades.push(trade);
    lastTradeTime[data.symbol] = Date.now();

    console.log("ENTRY:", trade);
}

// ===== EXIT =====
async function manageTrades() {

    for (let t of [...activeTrades]) {

        let price = await getPrice(t.stock);
        if (!price) continue;

        let pnl = t.type === "BUY"
            ? (price - t.entry) * t.qty
            : (t.entry - price) * t.qty;

        if (
            (t.type === "BUY" && (price <= t.sl || price >= t.target)) ||
            (t.type === "SELL" && (price >= t.sl || price <= t.target))
        ) {

            balance += pnl;

            let record = {
                stock: t.stock,
                type: t.type,
                entry: t.entry,
                exit: price,
                pnl,
                time: new Date().toLocaleString()
            };

            trades.push(record);
            logTrade(record);

            activeTrades = activeTrades.filter(x => x !== t);

            console.log("EXIT:", pnl);
        }
    }
}

// ===== MAIN LOOP =====
setInterval(async () => {

    if (!botRunning) return;

    if (!isMarketOpen()) {
        console.log("Market Closed");
        return;
    }

    let movers = await getTopMovers();

    for (let s of movers) {
        let signal = await analyze(s);
        if (signal) enterTrade(signal);
    }

    await manageTrades();

    console.log("Balance:", balance);
    console.log("Active Trades:", activeTrades.length);
    console.log("----------");

}, 5000);

// ===== API =====
app.get("/status", (req, res) => {
    res.json({
        balance: balance,
        running: botRunning,
        activeTrades: activeTrades,
        history: trades
    });
});

app.get("/start", (req, res) => {
    botRunning = true;
    res.send("Bot Started");
});

app.get("/stop", (req, res) => {
    botRunning = false;
    res.send("Bot Stopped");
});

// ===== SERVER =====
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log("Server started"));