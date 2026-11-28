"use strict";
var R = window.RADAR || { rows: [], live: [], meta: {} };
var rows = R.rows || [], live = R.live || [];
var $ = function (id) { return document.getElementById(id); };
var esc = function (s) { return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]; }); };
function money(v) {
  if (v == null || !isFinite(v)) return "—";
  var a = Math.abs(v), s = v < 0 ? "-$" : "$";
  if (a >= 1e9) return s + (a / 1e9).toFixed(2) + "B";
  if (a >= 1e6) return s + (a / 1e6).toFixed(2) + "M";
  if (a >= 1e3) return s + (a / 1e3).toFixed(1) + "K";
  return s + a.toFixed(0);
}
function full(v) { return v == null ? "—" : "$" + Math.round(v).toLocaleString("en-US"); }
function pct(v, dec) {
  if (v == null) return '<span class="nil">—</span>';
  var cls = v > 0 ? "pos" : v < 0 ? "neg" : "";
  return '<span class="' + cls + '">' + (v > 0 ? "+" : "") + v.toFixed(dec == null ? 1 : dec) + "%</span>";
}
function age(d) {
  if (d == null) return "—";
  return d < 365 ? d + "d" : (d / 365).toFixed(1) + "y";
}
var COLS = [
  { k: "rank", label: "Rank", num: false },
  { k: "name", label: "Protocol", num: false },
  { k: "tvl_usd", label: "TVL", num: true },
  { k: "change_7d_pct", label: "7d %", num: true },
  { k: "age_days", label: "Age", num: true },
  { k: "implied_value_usd", label: "Implied value", num: true },
  { k: "odds_pct", label: "Odds %", num: true },
  { k: "expected_value_usd", label: "Expected value", num: true },
  { k: "perhour", label: "$/hour", num: true },
  { k: "verdict", label: "Verdict", num: false }
];
var sortKey = "implied_value_usd", sortDir = -1;
function val(r, k) {
  if (k === "perhour") return r.farm ? r.farm.usd_per_hour : null;
  if (k === "verdict") return r.farm ? r.farm.verdict : "";
  return r[k];
}
function renderHeads() {
  $("heads").innerHTML = COLS.map(function (c) {
    var on = sortKey === c.k || (c.k === "perhour" && sortKey === "perhour");
    var arr = on ? ' <span class="arr">' + (sortDir === 1 ? "▲" : "▼") + "</span>" : "";
    return '<th class="sortable' + (c.num ? " num" : "") + '" data-k="' + c.k + '" scope="col">' + c.label + arr + "</th>";
  }).join("");
  Array.prototype.forEach.call($("heads").children, function (th) {
    th.addEventListener("click", function () {
      var k = th.getAttribute("data-k");
      if (sortKey === k) sortDir = -sortDir;
      else { sortKey = k; sortDir = (k === "name" || k === "verdict" || k === "rank") ? 1 : -1; }
      render();
    });
  });
}
function filtered() {
  var q = $("q").value.trim().toLowerCase(), cat = $("cat").value, ver = $("verdict").value, w = $("watch").checked;
  var out = rows.filter(function (r) {
    if (q && r.name.toLowerCase().indexOf(q) < 0 && r.slug.toLowerCase().indexOf(q) < 0) return false;
    if (cat && r.category !== cat) return false;
    if (ver && (!r.farm || r.farm.verdict !== ver)) return false;
    if (w && !r.watchlist) return false;
    return true;
  });
  out.sort(function (a, b) {
    var x = val(a, sortKey), y = val(b, sortKey);
    if (x == null && y == null) return a.rank - b.rank;
    if (x == null) return 1;
    if (y == null) return -1;
    if (typeof x === "string") return sortDir * x.localeCompare(y) || a.rank - b.rank;
    return sortDir * (x - y) || a.rank - b.rank;
  });
  return out;
}
function badge(v) { return '<span class="badge b-' + esc(v) + '">' + esc(v) + "</span>"; }
function render() {
  renderHeads();
  var out = filtered();
  $("count").textContent = out.length + " of " + rows.length + " shown";
  $("empty").hidden = out.length > 0;
  $("rows").innerHTML = out.map(function (r) {
    var f = r.farm || {};
    return '<tr tabindex="0" data-slug="' + esc(r.slug) + '" class="' + (r.rank <= 3 ? "top" + r.rank : "") + '">' +
      '<td class="rank">' + r.rank + "</td>" +
      '<td><span class="pname">' + esc(r.name) + (r.watchlist ? '<span class="star" title="On the watchlist">★ watchlist</span>' : "") + '</span><span class="pcat">' + esc(r.category) + "</span></td>" +
      '<td class="num">' + money(r.tvl_usd) + "</td>" +
      '<td class="num">' + pct(r.change_7d_pct) + "</td>" +
      '<td class="num">' + age(r.age_days) + "</td>" +
      '<td class="num"><strong>' + money(r.implied_value_usd) + "</strong></td>" +
      '<td class="num">' + (r.odds_pct == null ? "—" : r.odds_pct.toFixed(1) + "%") + "</td>" +
      '<td class="num">' + money(r.expected_value_usd) + "</td>" +
      '<td class="num">' + (f.usd_per_hour == null ? "—" : "$" + f.usd_per_hour.toFixed(2)) + "</td>" +
      "<td>" + (f.verdict ? badge(f.verdict) : "—") + "</td></tr>";
  }).join("");
  Array.prototype.forEach.call($("rows").children, function (tr) {
    var open = function () { openDetail(tr.getAttribute("data-slug")); };
    tr.addEventListener("click", open);
    tr.addEventListener("keydown", function (e) { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); open(); } });
  });
}
function renderLive() {
  $("live").innerHTML = live.map(function (r) {
    return "<tr><td><span class=\"pname\">" + esc(r.name) + '</span></td><td>' + esc(r.category) + '</td><td class="num">' + money(r.mcap_usd) + '</td><td class="num">' + money(r.tvl_usd) + '</td><td class="num">' + (r.ratio == null ? "—" : r.ratio.toFixed(1) + "×") + "</td></tr>";
  }).join("");
}
function cell(label, value) { return "<div><span>" + esc(label) + "</span><strong>" + value + "</strong></div>"; }
function openDetail(slug) {
  var r = null;
  rows.forEach(function (x) { if (x.slug === slug) r = x; });
  if (!r) return;
  var f = r.farm || {};
  $("detail").innerHTML =
    '<p class="d-cat">' + esc(r.category) + (r.watchlist ? " · ★ on the watchlist" : "") + " · rank #" + r.rank + "</p>" +
    '<h2 id="d-name">' + esc(r.name) + "</h2>" +
    '<p class="chains">Slug: ' + esc(r.slug) + "</p>" +
    '<div class="d-grid">' +
    cell("TVL", full(r.tvl_usd)) +
    cell("7d TVL change", r.change_7d_pct == null ? "—" : (r.change_7d_pct > 0 ? "+" : "") + r.change_7d_pct.toFixed(2) + "%") +
    cell("Age", r.age_days == null ? "—" : r.age_days.toLocaleString("en-US") + " days (" + age(r.age_days) + ")") +
    cell("Implied value", full(r.implied_value_usd)) +
    cell("Multiple applied", r.multiple_applied == null ? "—" : r.multiple_applied.toFixed(3) + "× TVL") +
    cell("Peer fit", esc(r.peer_fit === "category" ? "Category fit" : "Global fit")) +
    cell("Launch odds", r.odds_pct == null ? "—" : r.odds_pct.toFixed(1) + "%") +
    cell("Expected value", full(r.expected_value_usd)) +
    "</div>" +
    "<h3>Chains (" + (r.chains ? r.chains.length : 0) + ")</h3>" +
    '<p class="chains">' + esc((r.chains || []).join(", ") || "—") + "</p>" +
    "<h3>Farm economics " + (f.verdict ? badge(f.verdict) : "") + "</h3>" +
    '<div class="d-grid">' +
    cell("Capital", full(f.capital_usd)) +
    cell("Time", (f.hours_per_week == null ? "—" : f.hours_per_week + " h/week × " + f.weeks + " weeks")) +
    cell("Estimated cost", full(f.est_cost_usd)) +
    cell("Estimated reward", full(f.est_reward_usd)) +
    cell("Return rate", f.usd_per_hour == null ? "—" : "$" + f.usd_per_hour.toFixed(2) + " / hour") +
    cell("Verdict", esc(f.verdict || "—")) +
    "</div>" +
    "<h3>Farm plan</h3>" +
    '<ol class="plan">' + (r.farm_plan || []).map(function (s) { return "<li>" + esc(s) + "</li>"; }).join("") + "</ol>";
  $("drawer").hidden = false;
  $("scrim").hidden = false;
  try { history.replaceState(null, "", "#p=" + encodeURIComponent(r.slug)); } catch (e) {}
  $("close").focus();
}
function closeDetail() {
  $("drawer").hidden = true;
  $("scrim").hidden = true;
  try { history.replaceState(null, "", location.pathname + location.search); } catch (e) {}
}
function init() {
  var cats = {};
  rows.forEach(function (r) { cats[r.category] = 1; });
  $("cat").innerHTML = '<option value="">All categories</option>' + Object.keys(cats).sort().map(function (c) { return '<option value="' + esc(c) + '">' + esc(c) + "</option>"; }).join("");
  ["q", "cat", "verdict", "watch"].forEach(function (id) {
    $(id).addEventListener("input", render);
    $(id).addEventListener("change", render);
  });
  $("close").addEventListener("click", closeDetail);
  $("scrim").addEventListener("click", closeDetail);
  document.addEventListener("keydown", function (e) { if (e.key === "Escape") closeDetail(); });
  var h = location.hash || "", m;
  if ((m = h.match(/[#&]watchlist=1/))) $("watch").checked = true;
  render();
  renderLive();
  if ((m = h.match(/[#&]p=([^&]+)/))) openDetail(decodeURIComponent(m[1]));
}
init();
