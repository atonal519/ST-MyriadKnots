import { d as e, f as t, g as n, i as r, p as i, r as a, t as o } from "./operation-menu-controller-DzqQqKY-.js";
import { a as s, i as c, n as l, r as u, t as d } from "./qianchuang-static~index~qianchuang-view-BjvgQjlB.js";
import { i as f, n as p, r as m, t as h } from "./qianchuang-static~qianchuang-view-DIvqQFgF.js";
//#region src/qianchuang-map-catalog.js
var g = "https://st-myriadknots.pages.dev/", _ = (e, t) => Object.hasOwn(e, t), v = (e) => Array.isArray(e) && e.length === 2 && e.every((e) => Number.isFinite(e) && e >= 0 && e <= 100), y = (e) => Array.isArray(e) && e.length > 0 && e.every(v), b = (e) => e && [
	"x",
	"y",
	"w",
	"h"
].every((t) => Number.isFinite(e[t])) && e.x >= 0 && e.y >= 0 && e.w > 0 && e.h > 0 && e.x + e.w <= 100.001 && e.y + e.h <= 100.001, x = (e) => Array.isArray(e) && e.length > 0 && e.every((e) => typeof e == "string" && e.trim()), S = (e, t) => JSON.stringify(e) === JSON.stringify(t);
function C(e, t) {
	if (t === "city") return x(e.aliases) && y(e.slots) && Array.isArray(e.groups) && e.groups.length > 0 && e.groups.every((e) => e && b(e.labelBox) && y(e.slots));
	let { regions: n, anchors: r } = e;
	return !!n && !!r && b(n.neutral) && Array.isArray(r.neutral) && r.neutral.every(v) && y(r.all) && [
		1,
		2,
		3,
		4,
		5
	].every((e) => Array.isArray(n.layouts?.[e]) && n.layouts[e].length === e && Array.isArray(r.layouts?.[e]) && r.layouts[e].length === e && n.layouts[e].every((e) => e && b(e.inset) && Array.isArray(e.contours) && e.contours.length > 0 && e.contours.every((e) => y(e) && e.length >= 3)) && r.layouts[e].every(y));
}
function w(n, r) {
	return n && /^[a-z0-9][a-z0-9-]*$/u.test(n.id) && /^[a-zA-Z0-9][a-zA-Z0-9._-]*\.svg$/u.test(n.file) && typeof n.label == "string" && n.label.trim() && Number.isFinite(n.width) && n.width > 0 && Number.isFinite(n.height) && n.height === n.width && /^[a-f0-9]{64}$/u.test(n.sha256) && (r === "city" || n.family !== "town" && t(n.family) && e(n.layout, n.family));
}
function T(e, t, n) {
	if (!w(e, t)) return null;
	let r = t === "city" ? [
		"aliases",
		"slots",
		"groups"
	] : ["regions", "anchors"];
	if (n) return [
		"file",
		"sha256",
		"width",
		"height",
		...t === "generic" ? ["family", "layout"] : []
	].some((t) => e[t] !== n[t]) || r.some((t) => _(e, t) && !S(e[t], n[t])) ? null : n;
	if (!C(e, t)) return null;
	let i = [
		"id",
		"label",
		"file",
		"width",
		"height",
		"sha256",
		...r,
		...t === "generic" ? [
			"family",
			"layout",
			"shortTags",
			"origin"
		] : []
	];
	return Object.fromEntries(i.filter((t) => _(e, t)).map((t) => [t, structuredClone(e[t])]));
}
function E(e) {
	if (Array.isArray(e)) return e;
	if (e?.schemaVersion !== 1 || !e.assets || !Array.isArray(e.points) || !Array.isArray(e.contours)) return [];
	let t = e.contours.map((t) => Array.isArray(t) ? t.map((t) => Number.isInteger(t) ? e.points[t] : null) : null);
	return Object.values(e.assets).flatMap((e) => {
		try {
			let n = {
				...e.regions,
				layouts: Object.fromEntries(Object.entries(e.regions.layouts).map(([e, n]) => [e, n.map((e) => {
					let n = e.contours.map((e) => Number.isInteger(e) ? t[e] : null);
					return {
						...e,
						contours: n,
						...e.contour === null ? { contour: n[0] } : {}
					};
				})]))
			};
			return n.regions === null && (n.regions = n.layouts[5]), [{
				...e,
				regions: n
			}];
		} catch {
			return [];
		}
	});
}
function D(e, t) {
	if (typeof e != "string" || !/^\s*(?:<\?xml\s[^?]*\?>\s*)?<svg\b/iu.test(e)) return !1;
	let n = /<svg\b[^>]*\bviewBox\s*=\s*["']([^"']+)["']/iu.exec(e)?.[1]?.trim().split(/[\s,]+/u).map(Number);
	if (!n || n.length !== 4 || !n.every(Number.isFinite) || n[2] <= 0 || n[3] <= 0 || Math.abs(n[2] / n[3] - t.width / t.height) > 1e-6) return !1;
	let r = [...e.matchAll(/\b(?:href|src)\s*=\s*["']([^"']*)["']/giu)].map((e) => e[1].trim()), i = [...e.matchAll(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*))\s*\)/giu)].map((e) => (e[1] ?? e[2] ?? e[3]).trim());
	return !/@import\b/iu.test(e) && r.every((e) => /^(?:#|data:image\/(?:png|jpeg|webp);base64,)/iu.test(e)) && i.every((e) => e.startsWith("#"));
}
function ee({ genericAssets: e, cityAssets: t, fetchImpl: r = globalThis.fetch, sanitizeSvg: i, baseUrl: a = g, timeoutMs: o = 8e3 } = {}) {
	let s = {
		generic: e,
		city: t
	}, c = {
		generic: { ...e },
		city: { ...t }
	}, l = /* @__PURE__ */ new Map(), u = /* @__PURE__ */ new Map(), d;
	async function f(e, t, n) {
		let i = new AbortController(), a;
		try {
			return await Promise.race([Promise.resolve().then(() => r(e, {
				mode: "cors",
				credentials: "omit",
				referrerPolicy: "no-referrer",
				redirect: "error",
				cache: n,
				signal: i.signal
			})).then((e) => {
				if (!e.ok) throw Error("地图素材暂时无法读取。");
				return t(e);
			}), new Promise((e, t) => {
				a = setTimeout(() => {
					i.abort(), t(Error("地图素材读取超时。"));
				}, o);
			})]);
		} finally {
			clearTimeout(a);
		}
	}
	let p = (e) => e === "city" ? "maps-real/" : "maps-library/";
	async function m(e) {
		let t = await f(new URL(p(e) + "catalog.json", a).href, (e) => e.json(), "no-cache"), n = e === "city" ? t?.cities : E(t);
		if (Array.isArray(n)) for (let t of n) {
			let n = T(t, e, _(c[e], t?.id) ? c[e][t.id] : null);
			!n || l.has(e + ":" + n.id) || (_(s[e], n.id) || (s[e][n.id] = n), l.set(e + ":" + n.id, n));
		}
	}
	function h() {
		return d ??= Promise.allSettled([m("generic"), m("city")]).then(() => void 0);
	}
	async function v(e, t, r) {
		let o;
		if (_(c[e], t.id)) try {
			return await r();
		} catch (e) {
			o = e;
		}
		await h();
		let s = e + ":" + t.id, d = l.get(s);
		if (!d) {
			if (o) throw o;
			return r();
		}
		return u.has(s) || u.set(s, (async () => {
			try {
				let t = new URL(p(e) + d.file, a);
				t.searchParams.set("v", d.sha256);
				let r = await f(t.href, (e) => e.text(), "force-cache");
				if (await n(r) !== d.sha256 || !D(r, d) || typeof i != "function") throw Error("地图素材内容无效。");
				let o = i(r);
				if (!D(o, d)) throw Error("地图素材内容无效。");
				return o;
			} catch (e) {
				throw o ?? e;
			}
		})()), u.get(s);
	}
	return Object.freeze({
		prepare: h,
		load: v
	});
}
var O = null, te = 0, k = /* @__PURE__ */ new Set();
function ne(e) {
	return O || (O = ee(e), O.prepare().then(() => {
		te += 1;
		for (let e of k) e();
	}), O);
}
function re() {
	return te;
}
function ie(e) {
	return k.add(e), () => k.delete(e);
}
function ae(e, t, n) {
	return O ? O.load(e, t, n) : n();
}
//#endregion
//#region src/ui/qianchuang-city-maps.js
var oe = {
	seoul: {
		id: "seoul",
		label: "首尔",
		file: "seoul.svg",
		width: 896,
		height: 896,
		sha256: "d204963e2dfa414722a9bac306b300d4348bcd60608bb9944afee5db36c81628",
		aliases: [
			"首尔",
			"首爾",
			"首尔特别市",
			"首爾特別市",
			"서울",
			"서울특별시",
			"Seoul",
			"汉城",
			"漢城",
			"汉城市",
			"漢城市",
			"서울시",
			"Hanseong",
			"Seoul City"
		],
		slots: [
			[46.09375, 92.41],
			[26.5625, 29.91],
			[71.763393, 71.21],
			[28.236607, 70.65],
			[71.205357, 35.49],
			[72.879464, 92.97],
			[26.5625, 7.03],
			[24.888393, 91.85],
			[27.120536, 50],
			[94.084821, 67.86],
			[46.651786, 31.58],
			[52.790179, 71.21],
			[77.901786, 53.91],
			[80.691964, 22.1],
			[62.834821, 58.37],
			[14.84375, 41.63],
			[39.955357, 62.83],
			[59.486607, 90.18],
			[84.040179, 40.51],
			[58.928571, 41.07],
			[35.491071, 39.4],
			[61.71875, 26.56],
			[85.15625, 92.41],
			[67.299107, 81.81],
			[13.727679, 67.3],
			[89.620536, 57.81],
			[66.741071, 48.33]
		],
		groups: [
			{
				labelBox: {
					x: 2.566964,
					y: 14.02,
					w: 24.553572,
					h: 5
				},
				slots: [[26.5625, 29.91], [26.5625, 7.03]]
			},
			{
				labelBox: {
					x: 44.419643,
					y: 10.67,
					w: 24.553571,
					h: 5
				},
				slots: [[46.651786, 31.58], [61.71875, 26.56]]
			},
			{
				labelBox: {
					x: 72.321429,
					y: 9.55,
					w: 24.553571,
					h: 5
				},
				slots: [[80.691964, 22.1]]
			},
			{
				labelBox: {
					x: .6,
					y: 50.85,
					w: 21.498214,
					h: 5
				},
				slots: [[27.120536, 50], [14.84375, 41.63]]
			},
			{
				labelBox: {
					x: 37.165179,
					y: 49.17,
					w: 24.553571,
					h: 5
				},
				slots: [
					[62.834821, 58.37],
					[39.955357, 62.83],
					[58.928571, 41.07],
					[35.491071, 39.4],
					[66.741071, 48.33]
				]
			},
			{
				labelBox: {
					x: 77.901786,
					y: 45.83,
					w: 21.498214,
					h: 5
				},
				slots: [
					[71.205357, 35.49],
					[77.901786, 53.91],
					[84.040179, 40.51],
					[89.620536, 57.81]
				]
			},
			{
				labelBox: {
					x: 5.915179,
					y: 75.96,
					w: 24.553571,
					h: 5
				},
				slots: [
					[28.236607, 70.65],
					[24.888393, 91.85],
					[13.727679, 67.3]
				]
			},
			{
				labelBox: {
					x: 39.397321,
					y: 79.87,
					w: 24.553572,
					h: 5
				},
				slots: [
					[46.09375, 92.41],
					[52.790179, 71.21],
					[59.486607, 90.18],
					[67.299107, 81.81]
				]
			},
			{
				labelBox: {
					x: 71.205357,
					y: 75.96,
					w: 24.553572,
					h: 5
				},
				slots: [
					[71.763393, 71.21],
					[72.879464, 92.97],
					[94.084821, 67.86],
					[85.15625, 92.41]
				]
			}
		]
	},
	beijing: {
		id: "beijing",
		label: "北京",
		file: "beijing.svg",
		width: 1e3,
		height: 1e3,
		sha256: "ffa6bb3a1060651f1886a240e24b896855ec85c1627acfd0d211612d24e31c48",
		aliases: [
			"北京",
			"北京市",
			"Beijing",
			"Peking",
			"北平",
			"北平市",
			"燕京",
			"Beiping",
			"Peiping"
		],
		slots: [
			[7, 54.29726],
			[27, 27.79562],
			[74, 29.2991],
			[29, 74.30252],
			[67.5, 73.79762],
			[51.5, 26.79704],
			[29.5, 6.803],
			[89, 76.29968],
			[8, 75.3011],
			[48, 69.2984],
			[92.5, 23.2964],
			[29, 93.80288],
			[7.5, 22.29782],
			[68, 94.29656],
			[14, 38.29754],
			[38.5, 38.29754],
			[61.5, 38.29754],
			[88.5, 39.29612],
			[79.5, 64.79918],
			[63.5, 17.30492],
			[39, 18.3035],
			[18.5, 63.8006],
			[35.5, 61.29854],
			[59.5, 60.29996],
			[40, 84.80444],
			[92.5, 87.29528],
			[77.5, 42.79676],
			[51, 38.80244]
		],
		groups: [
			{
				labelBox: {
					x: 8,
					y: 12.49154,
					w: 22,
					h: 5.61
				},
				slots: [
					[27, 27.79562],
					[29.5, 6.803],
					[7.5, 22.29782]
				]
			},
			{
				labelBox: {
					x: 39.5,
					y: 2.49452,
					w: 22,
					h: 5.61
				},
				slots: [
					[51.5, 26.79704],
					[63.5, 17.30492],
					[39, 18.3035]
				]
			},
			{
				labelBox: {
					x: 70,
					y: 12.99644,
					w: 22,
					h: 5.61
				},
				slots: [[74, 29.2991], [92.5, 23.2964]]
			},
			{
				labelBox: {
					x: 16,
					y: 45.99446,
					w: 22,
					h: 5.61
				},
				slots: [
					[7, 54.29726],
					[14, 38.29754],
					[18.5, 63.8006]
				]
			},
			{
				labelBox: {
					x: 38.5,
					y: 46.99304,
					w: 22,
					h: 5.61
				},
				slots: [
					[38.5, 38.29754],
					[61.5, 38.29754],
					[35.5, 61.29854],
					[59.5, 60.29996],
					[51, 38.80244]
				]
			},
			{
				labelBox: {
					x: 70.5,
					y: 51.49226,
					w: 22,
					h: 5.61
				},
				slots: [
					[88.5, 39.29612],
					[79.5, 64.79918],
					[77.5, 42.79676]
				]
			},
			{
				labelBox: {
					x: 3,
					y: 83.4917,
					w: 22,
					h: 5.61
				},
				slots: [
					[29, 74.30252],
					[8, 75.3011],
					[29, 93.80288]
				]
			},
			{
				labelBox: {
					x: 43,
					y: 79.99106,
					w: 22,
					h: 5.61
				},
				slots: [[48, 69.2984], [40, 84.80444]]
			},
			{
				labelBox: {
					x: 66,
					y: 81.49454,
					w: 22,
					h: 5.61
				},
				slots: [
					[67.5, 73.79762],
					[89, 76.29968],
					[68, 94.29656],
					[92.5, 87.29528]
				]
			}
		]
	},
	shanghai: {
		id: "shanghai",
		label: "上海",
		file: "shanghai.svg",
		width: 919,
		height: 919,
		sha256: "16cc1ffd12527d2a3ab2b6e0b42b281540a8148f6778ea36c155a4fddf474a4d",
		aliases: [
			"上海",
			"上海市",
			"Shanghai",
			"魔都",
			"申城",
			"Shanghai City"
		],
		slots: [
			[94.069641, 89.77],
			[45.647443, 7.62],
			[41.838955, 87.6],
			[70.674646, 26.66],
			[30.957563, 32.1],
			[23.884657, 69.1],
			[89.173014, 69.1],
			[50.54407, 28.29],
			[22.252448, 90.86],
			[31.501632, 51.14],
			[45.647443, 68.55],
			[89.173014, 31.01],
			[76.115343, 89.77],
			[59.249184, 88.68],
			[63.601741, 59.85],
			[17.899891, 24.48],
			[61.425462, 38.08],
			[39.118607, 20.13],
			[18.443961, 38.63],
			[82.100109, 57.13],
			[19.5321, 56.58],
			[35.31012, 76.17],
			[34.76605, 63.11],
			[41.294886, 37],
			[74.483134, 37],
			[73.394995, 64.2],
			[28.237214, 21.22],
			[57.072905, 69.1],
			[9.194777, 58.76]
		],
		groups: [
			{
				labelBox: {
					x: 2.121872,
					y: 11.65,
					w: 23.939064,
					h: 5
				},
				slots: [
					[30.957563, 32.1],
					[17.899891, 24.48],
					[28.237214, 21.22]
				]
			},
			{
				labelBox: {
					x: 47.823721,
					y: 13.28,
					w: 23.939065,
					h: 5
				},
				slots: [
					[45.647443, 7.62],
					[50.54407, 28.29],
					[39.118607, 20.13]
				]
			},
			{
				labelBox: {
					x: 77.203482,
					y: 5.66,
					w: 22.196518,
					h: 5
				},
				slots: [[70.674646, 26.66], [89.173014, 31.01]]
			},
			{
				labelBox: {
					x: .6,
					y: 45.92,
					w: 22.196518,
					h: 5
				},
				slots: [
					[31.501632, 51.14],
					[18.443961, 38.63],
					[19.5321, 56.58],
					[9.194777, 58.76]
				]
			},
			{
				labelBox: {
					x: 39.662677,
					y: 48.1,
					w: 23.939064,
					h: 5
				},
				slots: [
					[63.601741, 59.85],
					[61.425462, 38.08],
					[34.76605, 63.11],
					[41.294886, 37]
				]
			},
			{
				labelBox: {
					x: 72.306855,
					y: 40.48,
					w: 23.939064,
					h: 5
				},
				slots: [
					[82.100109, 57.13],
					[74.483134, 37],
					[73.394995, 64.2]
				]
			},
			{
				labelBox: {
					x: 2.121872,
					y: 76.93,
					w: 23.939064,
					h: 5
				},
				slots: [[23.884657, 69.1], [22.252448, 90.86]]
			},
			{
				labelBox: {
					x: 40.206746,
					y: 76.39,
					w: 23.939065,
					h: 5
				},
				slots: [
					[41.838955, 87.6],
					[45.647443, 68.55],
					[59.249184, 88.68],
					[35.31012, 76.17],
					[57.072905, 69.1]
				]
			},
			{
				labelBox: {
					x: 69.042437,
					y: 75.85,
					w: 23.939065,
					h: 5
				},
				slots: [
					[94.069641, 89.77],
					[89.173014, 69.1],
					[76.115343, 89.77]
				]
			}
		]
	},
	guangzhou: {
		id: "guangzhou",
		label: "广州",
		file: "guangzhou.svg",
		width: 946,
		height: 946,
		sha256: "3d224d5f4cae0e8d59054491949ea7de58435e866831de059011ca495fd38409",
		aliases: [
			"广州",
			"广州市",
			"廣州",
			"廣州市",
			"Guangzhou",
			"Canton",
			"羊城",
			"穗城",
			"Guangzhou City"
		],
		slots: [
			[90.697674, 7.08],
			[89.640592, 91.65],
			[94.926004, 49.37],
			[46.300211, 91.12],
			[26.215645, 27.7],
			[71.67019, 32.98],
			[65.327696, 71.56],
			[25.687104, 73.15],
			[5.073996, 28.22],
			[92.811839, 28.22],
			[25.687104, 7.08],
			[67.44186, 92.71],
			[5.073996, 70.51],
			[29.386892, 53.59],
			[46.300211, 68.39],
			[45.243129, 27.7],
			[93.868922, 64.69],
			[36.257928, 39.85],
			[59.513742, 24],
			[16.701903, 62.05],
			[60.042283, 57.29],
			[82.769556, 41.97],
			[58.985201, 37.21],
			[20.401691, 42.49],
			[35.729387, 18.71],
			[37.315011, 77.38],
			[73.255814, 82.66],
			[36.786469, 62.58],
			[35.200846, 92.71],
			[64.799154, 47.25],
			[79.598309, 8.14],
			[15.116279, 32.98],
			[36.257928, 7.61]
		],
		groups: [
			{
				labelBox: {
					x: 8.245243,
					y: 15.15,
					w: 23.255814,
					h: 5
				},
				slots: [
					[26.215645, 27.7],
					[5.073996, 28.22],
					[25.687104, 7.08],
					[15.116279, 32.98]
				]
			},
			{
				labelBox: {
					x: 45.77167,
					y: 9.87,
					w: 23.255814,
					h: 5
				},
				slots: [
					[45.243129, 27.7],
					[59.513742, 24],
					[35.729387, 18.71],
					[36.257928, 7.61]
				]
			},
			{
				labelBox: {
					x: 76.427061,
					y: 15.15,
					w: 22.972939,
					h: 5
				},
				slots: [
					[90.697674, 7.08],
					[71.67019, 32.98],
					[92.811839, 28.22],
					[79.598309, 8.14]
				]
			},
			{
				labelBox: {
					x: .6,
					y: 46.87,
					w: 22.972939,
					h: 5
				},
				slots: [
					[29.386892, 53.59],
					[16.701903, 62.05],
					[20.401691, 42.49]
				]
			},
			{
				labelBox: {
					x: 36.786469,
					y: 46.87,
					w: 23.255814,
					h: 5
				},
				slots: [
					[36.257928, 39.85],
					[60.042283, 57.29],
					[58.985201, 37.21],
					[36.786469, 62.58],
					[64.799154, 47.25]
				]
			},
			{
				labelBox: {
					x: 74.312896,
					y: 53.74,
					w: 23.255814,
					h: 5
				},
				slots: [
					[94.926004, 49.37],
					[93.868922, 64.69],
					[82.769556, 41.97]
				]
			},
			{
				labelBox: {
					x: .6,
					y: 87.56,
					w: 22.972939,
					h: 5
				},
				slots: [[25.687104, 73.15], [5.073996, 70.51]]
			},
			{
				labelBox: {
					x: 44.714588,
					y: 79.64,
					w: 23.255814,
					h: 5
				},
				slots: [
					[46.300211, 91.12],
					[65.327696, 71.56],
					[67.44186, 92.71],
					[46.300211, 68.39],
					[37.315011, 77.38],
					[35.200846, 92.71]
				]
			},
			{
				labelBox: {
					x: 70.613108,
					y: 72.76,
					w: 23.255814,
					h: 5
				},
				slots: [[89.640592, 91.65], [73.255814, 82.66]]
			}
		]
	},
	tokyo: {
		id: "tokyo",
		label: "东京",
		file: "tokyo.svg",
		width: 958,
		height: 958,
		sha256: "928da4326b298ea9084b6aee00a078b6eedc0d7848841189845daa4fb7fb6f29",
		aliases: [
			"东京",
			"東京",
			"东京都",
			"東京都",
			"Tokyo",
			"江户",
			"江戶",
			"江戸",
			"Edo",
			"Tokio",
			"Tokyo Metropolis",
			"とうきょう",
			"トウキョウ"
		],
		slots: [
			[93.841336, 8.66],
			[5.114823, 89.56],
			[5.114823, 7.1],
			[55.741127, 91.65],
			[45.824635, 7.62],
			[91.753653, 48.85],
			[31.210856, 71.29],
			[70.876827, 27.97],
			[25.469729, 26.41],
			[71.398747, 59.81],
			[26.51357, 92.69],
			[72.964509, 7.1],
			[10.334029, 68.68],
			[51.043841, 27.97],
			[52.087683, 72.86],
			[5.114823, 26.93],
			[94.363257, 29.02],
			[23.903967, 8.66],
			[65.135699, 43.63],
			[37.473904, 36.85],
			[42.17119, 61.38],
			[41.127349, 90.08],
			[81.31524, 38.41],
			[16.597077, 36.85],
			[21.816284, 62.42],
			[27.035491, 40.5],
			[82.881002, 59.81],
			[34.864301, 10.23],
			[60.960334, 31.63],
			[6.680585, 58.77],
			[47.912317, 37.89],
			[5.114823, 37.89],
			[5.114823, 78.6],
			[83.402923, 7.1]
		],
		groups: [
			{
				labelBox: {
					x: 1.983299,
					y: 14.51,
					w: 22.964509,
					h: 5
				},
				slots: [
					[5.114823, 7.1],
					[25.469729, 26.41],
					[5.114823, 26.93],
					[23.903967, 8.66]
				]
			},
			{
				labelBox: {
					x: 37.995825,
					y: 14.51,
					w: 22.964509,
					h: 5
				},
				slots: [
					[45.824635, 7.62],
					[51.043841, 27.97],
					[34.864301, 10.23],
					[60.960334, 31.63]
				]
			},
			{
				labelBox: {
					x: 71.398747,
					y: 16.6,
					w: 22.96451,
					h: 5
				},
				slots: [
					[93.841336, 8.66],
					[70.876827, 27.97],
					[72.964509, 7.1],
					[94.363257, 29.02],
					[83.402923, 7.1]
				]
			},
			{
				labelBox: {
					x: 6.158664,
					y: 50.01,
					w: 22.964509,
					h: 5
				},
				slots: [
					[16.597077, 36.85],
					[21.816284, 62.42],
					[27.035491, 40.5],
					[6.680585, 58.77],
					[5.114823, 37.89]
				]
			},
			{
				labelBox: {
					x: 37.473904,
					y: 45.83,
					w: 22.964509,
					h: 5
				},
				slots: [
					[65.135699, 43.63],
					[37.473904, 36.85],
					[42.17119, 61.38],
					[47.912317, 37.89]
				]
			},
			{
				labelBox: {
					x: 66.179541,
					y: 47.4,
					w: 22.964509,
					h: 5
				},
				slots: [
					[91.753653, 48.85],
					[71.398747, 59.81],
					[81.31524, 38.41],
					[82.881002, 59.81]
				]
			},
			{
				labelBox: {
					x: 8.246347,
					y: 77.67,
					w: 22.964509,
					h: 5
				},
				slots: [
					[5.114823, 89.56],
					[31.210856, 71.29],
					[26.51357, 92.69],
					[10.334029, 68.68],
					[5.114823, 78.6]
				]
			},
			{
				labelBox: {
					x: 30.688935,
					y: 76.1,
					w: 22.96451,
					h: 5
				},
				slots: [
					[55.741127, 91.65],
					[52.087683, 72.86],
					[41.127349, 90.08]
				]
			}
		]
	},
	"new-york": {
		id: "new-york",
		label: "纽约",
		file: "new-york.svg",
		width: 1e3,
		height: 1e3,
		sha256: "459631c9d33a4200e90d162b373e4257eba0978cfa93ccd6d5eae4ab7c6521f2",
		aliases: [
			"纽约",
			"紐約",
			"纽约市",
			"紐約市",
			"New York",
			"New York City",
			"NYC",
			"大苹果",
			"大蘋果",
			"Big Apple",
			"The Big Apple",
			"N.Y.C.",
			"纽约城",
			"紐約城",
			"NewYork"
		],
		slots: [
			[7, 6.80236],
			[9, 90.80336],
			[91.5, 77.30284],
			[91, 41.2981],
			[24, 28.30058],
			[23, 70.80408],
			[75, 59.79844],
			[62.5, 27.30464],
			[32, 51.29774],
			[43, 32.7974],
			[25.5, 6.80236],
			[69.5, 43.30004],
			[92.5, 58.2995],
			[64.5, 78.80178],
			[7, 31.80146],
			[7, 64.79826],
			[55.5, 65.30126],
			[22, 41.8011],
			[71.5, 17.305],
			[41, 67.79614],
			[79.5, 34.79934],
			[7, 78.29878],
			[18, 58.8025],
			[32, 18.30094],
			[90, 27.30464],
			[63, 56.29756],
			[33, 76.79984],
			[46, 57.7965],
			[35.5, 40.7951],
			[84, 66.2972],
			[60, 38.80322],
			[46.5, 22.79776],
			[28.5, 61.29738],
			[65.5, 66.2972],
			[75, 26.29864],
			[35, 6.80236],
			[35.5, 27.30464],
			[13, 38.80322]
		],
		groups: [
			{
				labelBox: {
					x: 3.5,
					y: 15.28294,
					w: 22,
					h: 5.03
				},
				slots: [
					[7, 6.80236],
					[24, 28.30058],
					[25.5, 6.80236],
					[7, 31.80146],
					[32, 18.30094]
				]
			},
			{
				labelBox: {
					x: 42.5,
					y: 9.28718,
					w: 22,
					h: 5.03
				},
				slots: [
					[62.5, 27.30464],
					[43, 32.7974],
					[46.5, 22.79776],
					[35, 6.80236],
					[35.5, 27.30464]
				]
			},
			{
				labelBox: {
					x: 69.5,
					y: 4.28736,
					w: 22,
					h: 5.03
				},
				slots: [
					[71.5, 17.305],
					[90, 27.30464],
					[75, 26.29864]
				]
			},
			{
				labelBox: {
					x: 3,
					y: 46.28786,
					w: 22,
					h: 5.03
				},
				slots: [
					[32, 51.29774],
					[7, 64.79826],
					[22, 41.8011],
					[18, 58.8025],
					[28.5, 61.29738],
					[13, 38.80322]
				]
			},
			{
				labelBox: {
					x: 42.5,
					y: 46.7808,
					w: 22,
					h: 5.03
				},
				slots: [
					[55.5, 65.30126],
					[63, 56.29756],
					[46, 57.7965],
					[35.5, 40.7951],
					[60, 38.80322],
					[65.5, 66.2972]
				]
			},
			{
				labelBox: {
					x: 71,
					y: 47.2838,
					w: 22,
					h: 5.03
				},
				slots: [
					[91, 41.2981],
					[75, 59.79844],
					[69.5, 43.30004],
					[92.5, 58.2995],
					[79.5, 34.79934],
					[84, 66.2972]
				]
			},
			{
				labelBox: {
					x: 13.5,
					y: 84.28448,
					w: 22,
					h: 5.03
				},
				slots: [
					[9, 90.80336],
					[23, 70.80408],
					[7, 78.29878],
					[33, 76.79984]
				]
			},
			{
				labelBox: {
					x: 36,
					y: 77.28272,
					w: 22,
					h: 5.03
				},
				slots: [[64.5, 78.80178], [41, 67.79614]]
			}
		]
	},
	"los-angeles": {
		id: "los-angeles",
		label: "洛杉矶",
		file: "los-angeles.svg",
		width: 965,
		height: 965,
		sha256: "b0e98fa630a831f66c7a21758642ac94e133dfcf26671bfaae38dd191557808d",
		aliases: [
			"洛杉矶",
			"洛杉磯",
			"洛杉矶市",
			"洛杉磯市",
			"Los Angeles",
			"LA",
			"洛城",
			"罗省",
			"羅省",
			"L.A.",
			"City of Los Angeles"
		],
		slots: [
			[6.994819, 8.08],
			[93.005181, 90.98],
			[94.041451, 20],
			[38.082902, 90.98],
			[19.430052, 39.17],
			[64.507772, 78.55],
			[68.134715, 29.33],
			[41.709845, 69.74],
			[70.207254, 7.05],
			[42.746114, 30.88],
			[67.098446, 57.31],
			[82.642487, 74.92],
			[94.041451, 38.13],
			[5.958549, 26.74],
			[33.419689, 48.5],
			[53.108808, 88.91],
			[77.46114, 41.24],
			[55.181347, 22.07],
			[62.435233, 43.83],
			[57.253886, 66.11],
			[91.968912, 65.6],
			[19.948187, 7.56],
			[29.792746, 31.4],
			[83.160622, 30.88],
			[40.673575, 57.82],
			[77.46114, 63.01],
			[37.046632, 21.55],
			[7.512953, 38.13],
			[44.300518, 41.24],
			[70.725389, 70.78],
			[57.772021, 31.4],
			[86.787565, 43.83],
			[35.492228, 39.17],
			[47.927461, 63.01]
		],
		groups: [
			{
				labelBox: {
					x: 3.367876,
					y: 15.95,
					w: 22.797927,
					h: 5
				},
				slots: [
					[6.994819, 8.08],
					[5.958549, 26.74],
					[19.948187, 7.56],
					[29.792746, 31.4]
				]
			},
			{
				labelBox: {
					x: 36.528497,
					y: 6.62,
					w: 22.797928,
					h: 5
				},
				slots: [
					[42.746114, 30.88],
					[55.181347, 22.07],
					[37.046632, 21.55],
					[57.772021, 31.4]
				]
			},
			{
				labelBox: {
					x: 68.65285,
					y: 14.91,
					w: 22.797927,
					h: 5
				},
				slots: [
					[94.041451, 20],
					[68.134715, 29.33],
					[70.207254, 7.05],
					[83.160622, 30.88]
				]
			},
			{
				labelBox: {
					x: 38.601036,
					y: 47.55,
					w: 22.797928,
					h: 5
				},
				slots: [
					[67.098446, 57.31],
					[33.419689, 48.5],
					[62.435233, 43.83],
					[57.253886, 66.11],
					[40.673575, 57.82],
					[44.300518, 41.24],
					[35.492228, 39.17],
					[47.927461, 63.01]
				]
			},
			{
				labelBox: {
					x: 74.352332,
					y: 52.22,
					w: 22.797927,
					h: 5
				},
				slots: [
					[94.041451, 38.13],
					[77.46114, 41.24],
					[91.968912, 65.6],
					[77.46114, 63.01],
					[86.787565, 43.83]
				]
			},
			{
				labelBox: {
					x: 36.528497,
					y: 76.57,
					w: 22.797928,
					h: 5
				},
				slots: [
					[38.082902, 90.98],
					[64.507772, 78.55],
					[41.709845, 69.74],
					[53.108808, 88.91]
				]
			},
			{
				labelBox: {
					x: 74.352332,
					y: 81.75,
					w: 22.797927,
					h: 5
				},
				slots: [
					[93.005181, 90.98],
					[82.642487, 74.92],
					[70.725389, 70.78]
				]
			}
		]
	},
	chongqing: {
		id: "chongqing",
		label: "重庆",
		file: "chongqing.svg",
		width: 1e3,
		height: 1e3,
		sha256: "62135b31e3629bb02827e78288988cd74ee014dfaa34ae3f50f8bb76f0a311f5",
		aliases: [
			"重庆",
			"重庆市",
			"重慶",
			"重慶市",
			"Chongqing",
			"山城",
			"渝都"
		],
		slots: [
			[8.642, 94.6732],
			[91.399, 87.6046],
			[91.481, 11.7596],
			[39.881, 49.5138],
			[49.888, 93.4181],
			[78.1, 49.4533],
			[10.488, 12.7111],
			[8.505, 53.9259],
			[68.649, 22.6441],
			[40.027, 26.9517],
			[60.042, 71.4665],
			[37.844, 71.4192],
			[16.697, 33.3493],
			[11.095, 74.3298],
			[87.273, 68.513],
			[58.983, 44.5451],
			[86.396, 31.4793],
			[75.064, 94.891],
			[24.237, 55.9026],
			[25.635, 19.0328],
			[54.367, 26.1784],
			[91.46, 50.4114],
			[24.519, 72.9339],
			[73.054, 36.3039],
			[73.046, 68.0719],
			[62.477, 93.1079],
			[79.401, 82.7558],
			[28.4, 35.4844],
			[79.931, 18.5114],
			[47.193, 38.2619],
			[37.623, 15.8505]
		],
		groups: [
			{
				labelBox: {
					x: 11.3,
					y: 25.3,
					w: 20,
					h: 5.5
				},
				slots: [
					[10.488, 12.7111],
					[16.697, 33.3493],
					[25.635, 19.0328],
					[28.4, 35.4844]
				]
			},
			{
				labelBox: {
					x: 40,
					y: 16.2,
					w: 20,
					h: 5.5
				},
				slots: [
					[40.027, 26.9517],
					[54.367, 26.1784],
					[47.193, 38.2619],
					[37.623, 15.8505]
				]
			},
			{
				labelBox: {
					x: 67.3,
					y: 7.1,
					w: 20,
					h: 5.5
				},
				slots: [
					[91.481, 11.7596],
					[68.649, 22.6441],
					[86.396, 31.4793],
					[79.931, 18.5114]
				]
			},
			{
				labelBox: {
					x: 14.1,
					y: 59.6,
					w: 20,
					h: 5.5
				},
				slots: [[8.505, 53.9259], [24.237, 55.9026]]
			},
			{
				labelBox: {
					x: 47.7,
					y: 54.7,
					w: 20,
					h: 5.5
				},
				slots: [
					[39.881, 49.5138],
					[58.983, 44.5451],
					[73.054, 36.3039]
				]
			},
			{
				labelBox: {
					x: 69.4,
					y: 60.3,
					w: 20,
					h: 5.5
				},
				slots: [
					[78.1, 49.4533],
					[87.273, 68.513],
					[91.46, 50.4114],
					[73.046, 68.0719]
				]
			},
			{
				labelBox: {
					x: 16.2,
					y: 75.7,
					w: 20,
					h: 5.5
				},
				slots: [
					[8.642, 94.6732],
					[37.844, 71.4192],
					[11.095, 74.3298],
					[24.519, 72.9339]
				]
			},
			{
				labelBox: {
					x: 52.6,
					y: 82,
					w: 20,
					h: 5.5
				},
				slots: [
					[49.888, 93.4181],
					[75.064, 94.891],
					[62.477, 93.1079]
				]
			},
			{
				labelBox: {
					x: 60.3,
					y: 73.6,
					w: 20,
					h: 5.5
				},
				slots: [
					[91.399, 87.6046],
					[60.042, 71.4665],
					[79.401, 82.7558]
				]
			}
		]
	},
	"hong-kong": {
		id: "hong-kong",
		label: "香港",
		file: "hong-kong.svg",
		width: 994,
		height: 994,
		sha256: "23db58a8a46999394bfbc5553352a1802ee8ac8e04e03d0936b45b56531e89b8",
		aliases: [
			"香港",
			"香港特别行政区",
			"香港特別行政區",
			"Hong Kong",
			"港城",
			"香江",
			"HK",
			"H.K.",
			"Hong Kong SAR",
			"Hong Kong Special Administrative Region"
		],
		slots: [
			[78.78169, 8.741],
			[76.255533, 87.087],
			[8.251509, 41.19],
			[56.795775, 47.92],
			[91.714286, 44.133],
			[44.531187, 16.214],
			[49.957746, 73.818],
			[34.774648, 38.345],
			[84.660966, 65.588],
			[71.148893, 29.146],
			[10.573441, 22.577],
			[67.314889, 67.845],
			[91.48994, 28.227],
			[76.306841, 44.794],
			[54.613682, 30.633],
			[31.783702, 11.332],
			[58.631791, 18.159],
			[31.933602, 26.01],
			[70.739437, 56.356],
			[45.828974, 42.688],
			[88.963783, 54.796],
			[47.260563, 57.825],
			[44.607646, 30.246],
			[66.580483, 41.374],
			[69.414487, 77.254],
			[15.432596, 31.852]
		],
		groups: [
			{
				labelBox: {
					x: 12.474849,
					y: 15.492958,
					w: 20.120724,
					h: 5.030181
				},
				slots: [
					[8.251509, 41.19],
					[10.573441, 22.577],
					[31.933602, 26.01],
					[15.432596, 31.852]
				]
			},
			{
				labelBox: {
					x: 44.16499,
					y: 33.098592,
					w: 20.120724,
					h: 5.030181
				},
				slots: [
					[56.795775, 47.92],
					[54.613682, 30.633],
					[45.828974, 42.688],
					[66.580483, 41.374]
				]
			},
			{
				labelBox: {
					x: 67.404427,
					y: 19.71831,
					w: 20.120724,
					h: 5.030181
				},
				slots: [[78.78169, 8.741], [71.148893, 29.146]]
			},
			{
				labelBox: {
					x: 40.643863,
					y: 59.859155,
					w: 20.120725,
					h: 5.030181
				},
				slots: [[49.957746, 73.818], [47.260563, 57.825]]
			},
			{
				labelBox: {
					x: 62.474849,
					y: 59.859155,
					w: 20.120724,
					h: 5.030181
				},
				slots: [
					[76.255533, 87.087],
					[84.660966, 65.588],
					[67.314889, 67.845],
					[70.739437, 56.356],
					[88.963783, 54.796],
					[69.414487, 77.254]
				]
			},
			{
				labelBox: {
					x: 70.221328,
					y: 33.802817,
					w: 20.120724,
					h: 5.030181
				},
				slots: [
					[91.714286, 44.133],
					[91.48994, 28.227],
					[76.306841, 44.794]
				]
			},
			{
				labelBox: {
					x: 37.826962,
					y: 21.830986,
					w: 16.096579,
					h: 5.030181
				},
				slots: [[34.774648, 38.345], [44.607646, 30.246]]
			},
			{
				labelBox: {
					x: 54.024145,
					y: 10.56338,
					w: 16.096579,
					h: 5.030181
				},
				slots: [[58.631791, 18.159]]
			},
			{
				labelBox: {
					x: 34.305835,
					y: 9.15493,
					w: 16.096579,
					h: 5.030181
				},
				slots: [[44.531187, 16.214], [31.783702, 11.332]]
			}
		]
	},
	nagoya: {
		id: "nagoya",
		label: "名古屋",
		file: "nagoya.svg",
		width: 1e3,
		height: 1e3,
		sha256: "43d6b76e2e09cd620c76c2d1cd92e2e85f1f244fa5d9edeb9f0b4dcb74565c6b",
		aliases: [
			"名古屋",
			"名古屋市",
			"Nagoya",
			"Nagoya City",
			"なごや",
			"ナゴヤ"
		],
		slots: [
			[91.489, 15.583825],
			[16.768, 50.26255],
			[88.098, 63.397425],
			[52.421, 67.8711],
			[51.343, 34.018375],
			[18.411, 19.731525],
			[21.539, 77.8539],
			[88.999, 39.517175],
			[81.152, 87.0756],
			[44.345, 89.38545],
			[66.617, 13.25185],
			[70.11, 39.2384],
			[62.803, 88.342625],
			[36.595, 14.014425],
			[70.232, 68.90655],
			[34.627, 59.23055],
			[33.977, 40.369725],
			[53.465, 52.060575],
			[16.148, 34.955],
			[51.595, 7.6675],
			[72.534, 54.189],
			[19.759, 63.9889],
			[51.923, 20.938075],
			[8.543, 76.52345],
			[79.14, 18.979275]
		],
		groups: [
			{
				labelBox: {
					x: 25.3,
					y: 25.85,
					w: 20,
					h: 7.4
				},
				slots: [[18.411, 19.731525], [16.148, 34.955]]
			},
			{
				labelBox: {
					x: 38.6,
					y: 10.45,
					w: 20,
					h: 7.4
				},
				slots: [
					[36.595, 14.014425],
					[51.595, 7.6675],
					[51.923, 20.938075]
				]
			},
			{
				labelBox: {
					x: 65.2,
					y: .6,
					w: 20,
					h: 6.75
				},
				slots: [
					[91.489, 15.583825],
					[66.617, 13.25185],
					[79.14, 18.979275]
				]
			},
			{
				labelBox: {
					x: 27.4,
					y: 46.15,
					w: 20,
					h: 7.4
				},
				slots: [
					[16.768, 50.26255],
					[21.539, 77.8539],
					[44.345, 89.38545],
					[34.627, 59.23055],
					[33.977, 40.369725],
					[19.759, 63.9889],
					[8.543, 76.52345]
				]
			},
			{
				labelBox: {
					x: 49.1,
					y: 42.65,
					w: 20,
					h: 7.4
				},
				slots: [
					[88.098, 63.397425],
					[52.421, 67.8711],
					[81.152, 87.0756],
					[70.11, 39.2384],
					[62.803, 88.342625],
					[70.232, 68.90655],
					[53.465, 52.060575],
					[72.534, 54.189]
				]
			},
			{
				labelBox: {
					x: 52.6,
					y: 24.45,
					w: 20,
					h: 7.4
				},
				slots: [[51.343, 34.018375], [88.999, 39.517175]]
			}
		]
	}
}, A = (e) => String(e ?? "").normalize("NFKC").trim().toLocaleLowerCase();
function se(e) {
	let t = [e.displayName, ...e.aliases ?? []].map(A);
	return Object.values(oe).find((e) => e.aliases.some((e) => t.includes(A(e)))) ?? null;
}
function ce(e) {
	if (e.mapLevel === null) return [];
	let t = [e.displayName, ...e.aliases ?? []].map(A).filter(Boolean), n = (e.features ?? []).flatMap((e) => [e.source, ...e.source?.references ?? []]).map((e) => A(e?.quote)).filter(Boolean), r = (e) => !e || /^[\p{L}\p{N}· -]+(?:市|区|區|县|縣|州|郡|都|府|町|村|镇|鎮|街道|街|路|道|洞|里|号|號|番地|番|栋|棟|幢|座|楼|樓|层|層|室|丁目|시|구|동|군)$/u.test(e);
	return Object.values(oe).filter((e) => e.aliases.some((e) => {
		let i = A(e);
		return n.some((e) => e.startsWith(i) && t.some((t) => {
			let n = e.slice(i.length), a = n.indexOf(t);
			return a >= 0 && r(n.slice(0, a).trim()) && r(n.slice(a + t.length).trim());
		}));
	}));
}
function le({ moduleUrl: e = import.meta.url, fetchImpl: t = globalThis.fetch } = {}) {
	let n = new URL(e), r = new URL(n.pathname.includes("/src/ui/") ? "../../assets/maps-real/" : "../assets/maps-real/", n), i = /* @__PURE__ */ new Map();
	return (e) => {
		let n = oe[e];
		if (!n) throw Error("城市底图不可用。");
		return ae("city", n, () => {
			if (!i.has(e)) {
				let a = Promise.resolve().then(() => t(new URL(n.file + "?v=" + n.sha256.slice(0, 16), r).href)).then((e) => {
					if (!e.ok) throw Error("城市底图暂时无法读取。");
					return e.text();
				}).catch((t) => {
					throw i.delete(e), t;
				});
				i.set(e, a);
			}
			return i.get(e);
		});
	};
}
function ue(e, t) {
	let n = oe[e], r = /* @__PURE__ */ new Set(), i = 0;
	return t.map((e) => {
		let t = e.entityId ? n.groups[i++] : null, a = t?.slots ?? n.slots, o = [...new Map([...a, ...n.slots].filter((e) => !r.has(e.join(","))).map((e) => [e.join(","), e])).values()].slice(0, e.siteIds.length);
		for (let e of o) r.add(e.join(","));
		let s = e.siteIds.map((e, t) => {
			let r = o[t] ?? n.slots[t % n.slots.length];
			return {
				id: e,
				x: r[0],
				y: r[1]
			};
		});
		return {
			...e,
			labelBox: t?.labelBox ?? null,
			points: s,
			contours: [],
			contour: null
		};
	});
}
//#endregion
//#region src/ui/qianchuang-city-sheets.js
var j = (e) => String(e ?? "").normalize("NFKC").trim().toLocaleLowerCase(), de = new Set([
	"中国",
	"中國",
	"中华人民共和国",
	"China",
	"美国",
	"美國",
	"US",
	"USA",
	"United States",
	"United States of America",
	"韩国",
	"韓國",
	"대한민국",
	"Korea",
	"South Korea",
	"日本",
	"Japan"
].map(j)), fe = new Set(["香港", "Hong Kong"].map(j));
function pe(e) {
	if (Object.hasOwn(e, "mapLevel") && [
		null,
		"city",
		"country",
		"scope"
	].includes(e.mapLevel)) return e.mapLevel;
	if (["site", "interior"].includes(e.mapRole)) return null;
	let t = [e.displayName, ...e.aliases ?? []].map(j);
	return se(e) || t.some((e) => fe.has(e)) ? "city" : t.some((e) => de.has(e)) ? "country" : null;
}
function me(e, t) {
	let n = new Map(Array.from(t, (e) => [e, e]));
	return (t) => {
		let r = /* @__PURE__ */ new Set();
		for (; t && !n.has(t.entityId) && !r.has(t.entityId);) r.add(t.entityId), t = e.get(t.parentEntityId);
		let i = n.get(t?.entityId) ?? null;
		for (let e of r) n.set(e, i);
		return i;
	};
}
function he(e) {
	let t = e.places ?? [], n = new Map(t.map((e) => [e.entityId, e])), r = new Set(e.mapRootIds ?? []), i = new Map(t.map((e) => [e.entityId, pe(e)])), a = [], o = /* @__PURE__ */ new Set();
	function s(e) {
		if (!(o.has(e) || !n.has(e))) {
			o.add(e), a.push(e);
			for (let t of n.get(e).childEntityIds ?? []) s(t);
		}
	}
	for (let e of r) s(e);
	for (let e of t) n.has(e.parentEntityId) || s(e.entityId);
	for (let e of t) s(e.entityId);
	let c = /* @__PURE__ */ new Map(), l = /* @__PURE__ */ new Set(), u = (e, t, n) => c.set(e.entityId, {
		id: e.entityId,
		rootPlaceId: e.entityId,
		cityId: t === "city" ? e.entityId : null,
		label: e.displayName,
		assetId: t === "city" ? se(e)?.id ?? null : null,
		mapAssetId: e.mapAssetId ?? null,
		kind: t,
		rootMapRole: n,
		placeIds: [],
		entryIds: [],
		parentSheetId: null
	});
	for (let e of a) {
		let t = n.get(e), a = i.get(e), o = (t.childEntityIds ?? []).map((e) => n.get(e)).filter(Boolean), s = !n.has(t.parentEntityId), c = o.some((e) => e.mapRole !== "interior"), d = o.some((e) => i.get(e.entityId) || ["area", "site"].includes(e.mapRole) || !e.mapRole && e.childEntityIds?.length);
		a && o.length ? u(t, a, c ? "area" : "site") : !a && t.mapRole !== "interior" && (o.length && (s && c && (t.mapRole === "area" || !t.mapRole && d) || !s && t.mapLevel !== null && c && (t.mapStyle || o.some((e) => i.get(e.entityId) === "country"))) ? u(t, "tree", c ? "area" : "site") : s && (o.length || t.mapRole !== "area" && r.has(e) && t.mapRootEntityId === e) && l.add(e));
	}
	let d = l.size ? {
		id: "local-sites",
		label: "独立场地",
		kind: "sites",
		rootIds: [...l],
		placeIds: [],
		entryIds: [],
		parentSheetId: null
	} : null;
	d && c.set(d.id, d);
	let f = /* @__PURE__ */ new Map(), p = /* @__PURE__ */ new Set(), m = me(n, [...c.keys(), ...l]);
	for (let e of a) {
		let t = m(n.get(e)), r = l.has(t) ? d : c.get(t);
		f.set(e, r?.id ?? null), r ? r.placeIds.push(e) : p.add(e);
	}
	for (let e of c.values()) if (e.rootPlaceId) {
		let t = f.get(n.get(e.rootPlaceId).parentEntityId);
		t && t !== e.id && (e.parentSheetId = t, c.get(t).entryIds.push(e.rootPlaceId));
	}
	if (d) {
		let e = new Set(d.placeIds.flatMap((e) => ce(n.get(e))).map((e) => e.id));
		l.size === 1 && e.size === 1 && (d.assetId = [...e][0]);
	}
	for (let e of c.values()) if (e.kind === "tree") {
		let t = new Set(e.placeIds.flatMap((e) => ce(n.get(e))).map((e) => e.id));
		t.size === 1 && (e.assetId = [...t][0]);
	}
	let h = e.userPosition, g = f.get(h?.placeEntityId), _ = [...c.values()], v = _[0]?.id ?? null;
	if (h?.isCurrent === !0 && g) {
		let e = _.findIndex((e) => e.id === g);
		e > 0 && _.unshift(..._.splice(e, 1));
	}
	return {
		sheets: _,
		placeSheets: f,
		outside: p,
		byId: n,
		order: a,
		defaultSheetId: g ?? v
	};
}
function ge(e, t, n) {
	let { sheets: r, byId: i, outside: a, order: o } = t, s = r.find((e) => e.id === n), c = new Set(s?.entryIds ?? []), l = new Set(s ? [...s.placeIds, ...c] : a), u = o.filter((e) => l.has(e)).map((e) => {
		let t = i.get(e), n = c.has(e);
		return {
			...t,
			parentEntityId: l.has(t.parentEntityId) ? t.parentEntityId : null,
			childEntityIds: (t.childEntityIds ?? []).filter((e) => l.has(e)),
			...n || (pe(t) || t.mapRole === "area") && !t.childEntityIds?.length ? { mapRole: "site" } : {}
		};
	}), d = s?.rootIds ?? (s ? [s.rootPlaceId] : []);
	if (s?.kind === "sites") for (let e of u) e.parentEntityId || (e.mapRole = "site");
	else if (s) {
		let e = u.find((e) => e.entityId === s.rootPlaceId);
		e.mapRole = s.rootMapRole;
	}
	return {
		...e,
		places: u,
		mapRootIds: d,
		mapEntryIds: [...c],
		outsideRootIds: s ? [] : u.filter((e) => !e.parentEntityId).map((e) => e.entityId)
	};
}
function _e(e) {
	let t = e.places ?? [], n = new Map(t.map((e) => [e.entityId, e]));
	return (e.unassignedPlaceIds ?? []).filter((e) => {
		let t = n.get(e);
		return t && !n.has(t.parentEntityId) && !t.childEntityIds?.length && t.mapRootEntityId !== e && !["city", "scope"].includes(t.mapLevel) && pe(t) !== "country";
	});
}
//#endregion
//#region src/ui/qianchuang-browse.js
function ve(e, t) {
	let n = e.places ?? [], r = new Map(n.map((e) => [e.entityId, e])), i = (e.mapRootIds ?? []).filter((e) => r.has(e)), a = (e) => e && !e.directoryOnly && e.mapRole !== "interior", o = n.some((e) => !e.directoryOnly && ["area", "site"].includes(e.mapRole)), s = (e) => e && !e.directoryOnly && e.mapRole === "area", c = (e) => e && (s(e) || !e.mapRole && (e.childEntityIds ?? []).some((e) => s(r.get(e)))), l = t;
	if (l && !a(r.get(l)) && (l = void 0), l === void 0) {
		let e = i.length === 1 ? r.get(i[0]) : null;
		for (l = o && c(e) ? e.entityId : null; l;) {
			let e = r.get(l).childEntityIds ?? [];
			if (e.length !== 1 || !s(r.get(e[0])) || !r.get(e[0]).childEntityIds?.length) break;
			l = e[0];
		}
	}
	let u = r.get(l), d = u ? u.childEntityIds ?? [] : i, f = [], p = new Set(e.mapEntryIds ?? []), m = (e) => p.size ? (r.get(e)?.childEntityIds ?? []).flatMap((e) => p.has(e) ? [e] : m(e)) : [], h = (e) => {
		let t = r.get(e);
		return a(t) ? c(t) ? (t.childEntityIds ?? []).flatMap(h) : [e, ...m(e)] : m(e);
	};
	if (!o) f.push({
		entityId: null,
		siteIds: d.filter((e) => a(r.get(e)))
	});
	else if (u?.mapRole === "site") f.push({
		entityId: null,
		siteIds: [l, ...m(l)]
	});
	else {
		let e = [];
		for (let t of d) {
			let n = r.get(t);
			if (!a(n)) {
				e.push(...m(t));
				continue;
			}
			c(n) ? f.push({
				entityId: t,
				siteIds: h(t)
			}) : e.push(...h(t));
		}
		e.length && f.push({
			entityId: u?.mapRole === "area" && !f.length ? l : null,
			siteIds: e
		});
	}
	let g = [...new Set(f.flatMap((e) => e.siteIds))], _ = [], v = u;
	for (; v;) _.unshift(v.entityId), v = r.get(v.parentEntityId);
	return {
		scopeId: l,
		groups: f,
		pinIds: g,
		treeRootIds: (u?.mapRole === "site" ? [l] : d).filter((e) => r.has(e)),
		trail: _
	};
}
//#endregion
//#region src/ui/qianchuang-icons.js
/*! Lucide v1.17.0 — ISC License. Copyright (c) 2026 Lucide Icons and Contributors.
* Permission to use, copy, modify, and/or distribute this software for any purpose with or without fee is hereby granted,
* provided that the above copyright notice and this permission notice appear in all copies.
* THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES WITH REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED
* WARRANTIES OF MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR ANY SPECIAL, DIRECT, INDIRECT,
* OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN ACTION OF
* CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.
* Full upstream notice: docs/lucide-license.txt. Full icon catalog described in docs/qianchuang-assets.md. */
var M = /* @__PURE__ */ new Map(), ye = /* @__PURE__ */ new Map();
for (let e of s) {
	let t = JSON.stringify(f[e]);
	M.has(t) || M.set(t, e), ye.set(e, M.get(t));
}
var N = (e) => ye.get(c(e)) ?? null, be = (e) => String(e).replaceAll("&", "&amp;").replaceAll("\"", "&quot;").replaceAll("<", "&lt;"), xe = (e) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${f[c(e) ?? "MapPin"].map(([e, t]) => `<${e} ${Object.entries(t).map(([e, t]) => `${e}="${be(t)}"`).join(" ")}/>`).join("")}</svg>`, P = (e) => String(e ?? "").normalize("NFKC").toLocaleLowerCase("zh-CN").trim(), Se = (e) => String(e ?? "").replace(/\s+/gu, " ").trim(), Ce = 24;
function we(e, { rootIds: t = [], unassignedIds: n = [] } = {}) {
	let r = new Map(e.map((e) => [e.entityId, e])), i = /* @__PURE__ */ new Map(), a = /* @__PURE__ */ new Map(), o = /* @__PURE__ */ new Map(), s = /* @__PURE__ */ new Map(), c = e.map((e) => {
		let t = r.has(e.parentEntityId) ? e.parentEntityId : null, n = i.get(t) ?? [];
		n.push(e.entityId), i.set(t, n);
		let c = [], l = /* @__PURE__ */ new Set([e.entityId]), u = t;
		for (; u && r.has(u) && !l.has(u);) {
			l.add(u);
			let e = r.get(u);
			c.push(e.displayName), u = e.parentEntityId;
		}
		c.reverse();
		let d = c.map(P), f = JSON.stringify([...d, P(e.displayName)]), p = o.get(f) ?? [];
		p.push(e.entityId), o.set(f, p);
		let m = (c.length > 3 ? [
			c[0],
			"…",
			...c.slice(-2)
		] : c).join(" / "), h = JSON.stringify([P(m), P(e.displayName)]);
		s.set(h, (s.get(h) ?? 0) + 1);
		let g = {
			place: e,
			path: c,
			pathNames: d,
			short: m,
			shortKey: h,
			name: P(e.displayName),
			aliases: (e.aliases ?? []).map(P).filter(Boolean)
		};
		return a.set(e.entityId, g), g;
	}), l = new Map(t.map((e, t) => [e, t])), u = new Map(n.map((e, t) => [e, t])), d = (e) => l.get(e) ?? (u.has(e) ? t.length + 1 + u.get(e) : t.length);
	i.get(null)?.sort((e, t) => d(e) - d(t));
	let f = /* @__PURE__ */ new Map();
	for (let e of o.values()) {
		if (e.length < 2) continue;
		let t = /* @__PURE__ */ new Map();
		for (let n of e) {
			let e = r.get(n), a = i.get(n) ?? [], o = e.features?.find((e) => Se(e.text))?.text || (e.aliases ?? []).find((t) => P(t) !== P(e.displayName)) || a.slice(0, 2).map((e) => r.get(e).displayName).join("、"), s = [`${a.length} 个下级`, Se(o).slice(0, 28)].filter(Boolean).join(" · "), c = t.get(s) ?? [];
			c.push(n), t.set(s, c);
		}
		for (let [e, n] of t) n.forEach((t, r) => {
			f.set(t, n.length === 1 ? e : `${e} · 同路径第 ${r + 1} 处`);
		});
	}
	let p = (e) => {
		let t = a.get(e);
		if (!t) return {
			name: "",
			path: "",
			short: "",
			hint: ""
		};
		let { place: n, path: r } = t, i = r.join(" / "), o = s.get(t.shortKey) > 1 ? i : t.short;
		return {
			name: n.displayName,
			path: i,
			short: o,
			hint: f.get(e) ?? ""
		};
	}, m = (e, t) => t(e.place.entityId);
	function h(e, t) {
		let n = P(e).split(/[\s/／·>›]+/u).filter(Boolean);
		if (!n.length) return [];
		let r = [];
		for (let e of c) {
			if (!m(e, t)) continue;
			let i = 0, a = 0, o = 0;
			n.every((t) => e.name.includes(t) ? (i++, e.name === t && a++, !0) : e.aliases.some((e) => e.includes(t)) ? (o++, !0) : e.pathNames.some((e) => e.includes(t))) && r.push({
				id: e.place.entityId,
				own: i,
				exact: a,
				alias: o
			});
		}
		return r.sort((e, t) => t.exact - e.exact || t.own - e.own || t.alias - e.alias), r.map((e) => e.id);
	}
	function g(e, t) {
		let n = a.get(e);
		if (!n) return [];
		let r = [n.name, ...n.aliases], i = [];
		for (let e of c) {
			if (!m(e, t)) continue;
			let a = e.name === n.name, o = r.includes(e.name) || e.aliases.some((e) => r.includes(e)), s = Math.min(n.name.length, e.name.length) >= 2 && (n.name.includes(e.name) || e.name.includes(n.name)), c = 0;
			for (; n.pathNames.at(-1 - c) && n.pathNames.at(-1 - c) === e.pathNames.at(-1 - c);) c++;
			(a || o || s || c && e.name.slice(0, 2) === n.name.slice(0, 2)) && i.push({
				id: e.place.entityId,
				similarity: a ? 3 : o ? 2 : 1,
				suffix: c
			});
		}
		return i.sort((e, t) => t.similarity - e.similarity || t.suffix - e.suffix), i.slice(0, 5).map((e) => e.id);
	}
	return {
		byId: r,
		children: i,
		label: p,
		search: h,
		suggest: g
	};
}
function Te({ index: e, documentRef: t, eligible: n, value: r, selected: i = null, allowTop: a = !1, suggestions: o = null, collapsed: s = !1, label: c = "选择地点", onChange: l = () => {} }) {
	let u = (e, n = "", r = "") => {
		let i = t.createElement(e);
		return i.className = n, i.textContent = r, i;
	}, d = (e, t, n) => {
		let r = u("button", e, t);
		return r.type = "button", r.addEventListener("click", n), r;
	}, f = u("div", "qqj-place-picker"), p = u("div", "qqj-place-picker-panel"), m = u("input", "sp-dialog-input qqj-inline-select-search-input");
	m.type = "search", m.placeholder = "搜索名称、别名或路径", m.setAttribute("aria-label", m.placeholder), m.addEventListener("keydown", (e) => {
		e.key === "Enter" && !e.isComposing && e.keyCode !== 229 && (e.preventDefault?.(), e.stopPropagation?.());
	});
	let h = u("div", "qqj-place-picker-tools"), g = u("div", "qqj-place-picker-list"), _ = u("div", "qqj-place-picker-tools"), v = u("div", "qqj-inline-select-search-row"), y = d("secondary-action compact qqj-inline-select-search-clear", "清空", () => {
		m.value = "", x = 0, D(), m.focus?.({ preventScroll: !0 });
	});
	v.append(m, y), p.append(v, h, g, _);
	let b = null, x = 0, S = o !== null, C = /* @__PURE__ */ new Set();
	for (let [t, r] of e.byId) if (n(t)) {
		let n = /* @__PURE__ */ new Set([t]), i = r.parentEntityId;
		for (; e.byId.has(i) && !n.has(i) && !C.has(i);) n.add(i), C.add(i), i = e.byId.get(i).parentEntityId;
	}
	let w = (t) => {
		if (t === "") return "无（顶层地点）";
		let n = e.label(t);
		return n.name ? [
			n.name,
			n.short,
			n.hint
		].filter(Boolean).join(" · ") : c;
	}, T = s ? d("secondary-action qqj-place-picker-trigger", w(r), () => {
		p.hidden = !p.hidden, T.setAttribute("aria-expanded", String(!p.hidden)), p.hidden || m.focus?.({ preventScroll: !0 });
	}) : null;
	T && (T.setAttribute("aria-label", c), T.setAttribute("aria-expanded", "false"), p.hidden = !0, f.append(T)), f.append(p);
	let E = (e) => {
		e !== "" && !n(e) || (i ? i.has(e) ? i.delete(e) : i.add(e) : (r = e, T && (T.textContent = w(e), p.hidden = !0, T.setAttribute("aria-expanded", "false"))), l(e), D());
	};
	function D() {
		h.replaceChildren(), g.replaceChildren(), _.replaceChildren();
		let t = !!P(m.value), s = S && !t;
		if (s ? h.append(d("secondary-action compact", "浏览全部地点", () => {
			S = !1, x = 0, D();
		})) : !t && b && h.append(d("secondary-action compact", "上一级", () => {
			let t = e.byId.get(b)?.parentEntityId;
			b = e.byId.has(t) ? t : null, x = 0, D();
		}), u("span", "", e.label(b).name)), i?.size && h.append(u("span", "", `已选 ${i.size} 处`)), a && !t && !b) {
			let e = d("secondary-action qqj-place-picker-option", "无（顶层地点）", () => E(""));
			e.setAttribute("data-value", ""), e.setAttribute("aria-pressed", String(r === "")), g.append(e);
		}
		let c = t ? e.search(m.value, n) : s ? o : (e.children.get(b) ?? []).filter((e) => n(e) || C.has(e)), l = x * Ce;
		for (let a of c.slice(l, l + Ce)) {
			let o = u("div", "qqj-place-picker-row"), c = e.label(a), l = n(a), f = u("span", "qqj-place-picker-label");
			f.append(u("strong", "", c.name));
			let p = c.hint || (s ? `${e.children.get(a)?.length ?? 0} 个下级` : "");
			if ((c.short || p) && f.append(u("small", "", [c.short, p].filter(Boolean).join(" · "))), c.path && (f.title = [c.path, c.name].join(" / ")), i && l) {
				let e = u("label", "qqj-qianshi-person-choice"), t = u("input");
				t.type = "checkbox", t.checked = i.has(a), t.setAttribute("data-child-place", a), t.addEventListener("change", () => E(a)), e.append(t, f), o.append(e);
			} else if (!i && l) {
				let e = d("secondary-action qqj-place-picker-option", "", () => E(a));
				e.setAttribute("data-value", a), e.setAttribute("aria-pressed", String(r === a)), e.append(f), o.append(e);
			} else o.append(f);
			if (!t && !s && C.has(a)) {
				let e = d("secondary-action compact qqj-place-picker-open", "›", () => {
					b = a, x = 0, D();
				});
				e.setAttribute("aria-label", `浏览${c.name}的下级`), o.append(e);
			}
			g.append(o);
		}
		if (c.length || g.append(u("p", "qqj-qianshi-people-empty", s ? "暂无相似地点，可搜索或浏览。" : "没有匹配的地点。")), c.length > Ce) {
			let e = d("secondary-action compact", "上一页", () => {
				x--, D(), g.scrollTop = 0;
			}), t = d("secondary-action compact", "下一页", () => {
				x++, D(), g.scrollTop = 0;
			});
			e.disabled = x === 0, t.disabled = l + Ce >= c.length, _.append(e, u("span", "", `${l + 1}–${Math.min(l + Ce, c.length)} / ${c.length}`), t);
		}
	}
	return m.addEventListener("input", () => {
		x = 0, D(), g.scrollTop = 0;
	}), D(), {
		node: f,
		search: m
	};
}
//#endregion
//#region src/ui/qianchuang-map-anchors.js
var F = {
	...m,
	modern: {
		layouts: {
			1: [[
				[57.65, 74.95],
				[8.85, 40.25],
				[5.45, 85.55],
				[92.25, 34.55],
				[48.45, 35.25],
				[96.45, 92.85],
				[31.85, 78.25],
				[91.65, 5.25],
				[83.35, 63.75],
				[66.35, 96.75],
				[70.85, 39.55],
				[7.65, 62.85],
				[30.65, 57.05],
				[28.55, 35.65],
				[49.85, 54.75],
				[29.25, 94.55],
				[74.75, 79.75],
				[47.25, 96.45],
				[67.25, 58.15],
				[85.75, 48.85],
				[92.65, 19.85],
				[83.35, 92.85],
				[18.55, 77.25],
				[42.75, 84.95],
				[16.85, 93.45],
				[54.05, 85.25],
				[44.85, 68.85],
				[19.15, 56.05],
				[38.85, 45.75],
				[54.95, 64.85],
				[58.85, 39.75],
				[81.25, 37.05],
				[95.25, 60.45],
				[7.65, 73.65],
				[68.85, 68.85],
				[5.25, 52.05],
				[30.45, 67.65],
				[96.45, 46.05],
				[19.65, 46.05],
				[64.05, 85.65]
			]],
			2: [[
				[57.65, 74.95],
				[8.85, 40.25],
				[5.45, 85.55],
				[48.05, 30.95],
				[96.45, 92.85],
				[31.85, 78.25],
				[31.55, 53.25],
				[66.35, 96.75],
				[7.65, 62.85],
				[29.25, 94.55],
				[30.25, 35.25],
				[47.25, 96.45],
				[47.15, 50.55],
				[81.05, 90.25],
				[18.55, 77.25],
				[42.75, 84.95],
				[43.95, 64.45],
				[19.75, 52.15],
				[16.85, 93.45],
				[54.05, 85.25],
				[68.75, 83.15],
				[19.65, 65.25]
			], [
				[78.45, 40.05],
				[80.85, 73.65],
				[54.55, 60.55],
				[58.45, 25.85],
				[61.75, 42.85],
				[94.85, 35.15],
				[96.45, 53.25],
				[70.65, 58.15],
				[75.05, 25.25],
				[83.25, 62.05],
				[89.95, 24.85],
				[82.05, 50.85]
			]],
			3: [
				[
					[8.85, 40.25],
					[5.45, 85.55],
					[48.05, 30.95],
					[40.05, 62.05],
					[7.65, 62.85],
					[29.15, 30.05],
					[4.75, 24.55],
					[32.55, 45.45],
					[23.55, 60.55],
					[47.45, 45.55],
					[17.65, 26.85],
					[19.25, 42.55],
					[19.65, 71.25],
					[7.65, 73.65],
					[5.25, 52.05]
				],
				[
					[78.45, 40.05],
					[80.85, 73.65],
					[54.55, 60.55],
					[58.45, 25.85],
					[61.75, 42.85],
					[94.85, 35.15],
					[96.45, 53.25],
					[70.65, 58.15],
					[75.05, 25.25],
					[83.25, 62.05],
					[89.95, 24.85],
					[82.05, 50.85]
				],
				[
					[57.65, 74.95],
					[14.25, 96.85],
					[96.45, 92.85],
					[66.35, 96.75],
					[35.35, 95.15],
					[35.25, 74.85],
					[81.05, 90.25],
					[50.85, 91.65],
					[17.25, 84.45],
					[46.05, 74.85],
					[24.45, 95.25]
				]
			],
			4: [
				[
					[4.75, 24.55],
					[45.55, 27.95],
					[24.55, 19.95],
					[4.05, 42.45],
					[39.25, 13.45],
					[23.85, 31.45],
					[12.35, 13.25],
					[35.35, 23.95]
				],
				[
					[16.25, 66.65],
					[47.95, 45.55],
					[19.25, 42.55],
					[5.45, 85.55],
					[40.05, 62.05],
					[34.65, 43.55],
					[2.85, 65.25],
					[28.25, 60.55]
				],
				[
					[78.45, 40.05],
					[80.85, 73.65],
					[54.55, 60.55],
					[55.75, 26.85],
					[73.85, 56.75],
					[94.85, 35.15],
					[96.45, 53.25],
					[75.05, 25.25],
					[63.45, 42.05],
					[89.95, 24.85],
					[85.65, 50.85],
					[84.45, 61.65]
				],
				[
					[57.65, 74.95],
					[14.25, 96.85],
					[96.45, 92.85],
					[66.35, 96.75],
					[35.35, 95.15],
					[35.25, 74.85],
					[81.05, 90.25],
					[50.85, 91.65],
					[17.25, 84.45],
					[46.05, 74.85],
					[24.45, 95.25]
				]
			],
			5: [
				[
					[4.75, 24.55],
					[43.55, 30.25],
					[24.55, 19.95],
					[42.85, 13.55],
					[4.05, 42.45],
					[23.85, 31.45],
					[12.35, 13.25]
				],
				[
					[55.15, 21.35],
					[93.75, 20.05],
					[74.15, 22.95],
					[91.65, 37.65],
					[75.75, 10.65],
					[67.65, 35.25],
					[56.55, 10.65]
				],
				[
					[16.25, 66.65],
					[47.95, 45.55],
					[19.25, 42.55],
					[5.45, 85.55],
					[40.05, 62.05],
					[34.65, 43.55],
					[2.85, 65.25],
					[28.25, 60.55]
				],
				[
					[69.95, 53.15],
					[96.45, 53.25],
					[80.85, 73.65],
					[55.65, 35.25],
					[54.55, 60.55],
					[83.25, 53.25],
					[69.35, 64.65]
				],
				[
					[57.65, 74.95],
					[14.25, 96.85],
					[96.45, 92.85],
					[66.35, 96.75],
					[35.35, 95.15],
					[35.25, 74.85],
					[81.05, 90.25],
					[50.85, 91.65]
				]
			]
		},
		neutral: [[95.3, 70.565], [95.3, 82.535]],
		all: [
			[57.65, 74.95],
			[18.55, 5.25],
			[16.25, 66.65],
			[59.75, 5.75],
			[94.85, 70.25],
			[94.85, 35.15],
			[58.85, 39.75],
			[23.55, 36.55],
			[17.15, 97.15],
			[94.15, 96.35],
			[86.35, 8.95],
			[66.35, 96.75],
			[4.75, 24.55],
			[36.95, 63.05],
			[44.75, 95.85],
			[39.25, 13.45],
			[75.75, 63.85],
			[78.45, 40.05],
			[57.85, 57.65],
			[31.85, 78.25],
			[41.45, 31.65],
			[8.85, 40.25],
			[64.15, 23.15],
			[74.75, 79.75],
			[24.55, 19.95],
			[93.95, 54.55],
			[5.25, 5.25],
			[5.95, 82.15],
			[7.85, 53.35],
			[38.85, 45.75],
			[29.25, 94.55],
			[78.55, 26.05],
			[87.75, 83.15],
			[23.05, 52.25],
			[73.15, 7.85],
			[93.15, 22.35],
			[42.75, 84.95]
		]
	},
	town: {
		layouts: {
			1: [[
				[54.8305, 24.537],
				[20.4237, 68.4259],
				[16.0169, 26.5741],
				[87.2034, 47.3148],
				[48.5593, 64.9074],
				[81.1017, 17.1296],
				[19.0678, 96.3889],
				[35.5085, 33.6111],
				[68.2203, 47.8704],
				[9.7458, 47.5],
				[35.8475, 16.0185],
				[27.7119, 50.6481],
				[69.4068, 32.6852],
				[2.7966, 67.5],
				[51.9492, 39.1667],
				[85, 32.3148],
				[94.8305, 62.1296],
				[34.4915, 74.3519],
				[68.0508, 16.7593],
				[21.2712, 82.8704],
				[96.3559, 16.3889],
				[67.7119, 61.5741],
				[22.7966, 38.4259],
				[41.1017, 52.5]
			]],
			2: [[
				[54.8305, 24.537],
				[87.2034, 47.3148],
				[21.6102, 20.0926],
				[81.1017, 17.1296],
				[59.2373, 54.537],
				[25, 41.2037],
				[38.7288, 20.0926],
				[69.4068, 32.6852],
				[51.9492, 39.1667],
				[85, 32.3148],
				[94.8305, 62.1296],
				[72.6271, 58.2407],
				[68.0508, 16.7593],
				[73.3051, 45.0926]
			], [
				[20.4237, 68.4259],
				[5, 34.9074],
				[48.5593, 64.9074],
				[19.0678, 96.3889],
				[40.4237, 42.6852],
				[2.7966, 67.5],
				[34.4915, 74.3519],
				[35.8475, 59.3519],
				[21.2712, 82.8704],
				[14.1525, 46.0185],
				[10.9322, 80.8333]
			]],
			3: [
				[
					[45.1695, 20.6481],
					[87.2034, 13.0556],
					[93.8136, 53.0556],
					[15, 22.8704],
					[66.3559, 15.2778],
					[25, 41.2037],
					[30.4237, 17.3148],
					[92.2881, 31.9444],
					[51.4407, 34.1667],
					[27.8814, 29.3519]
				],
				[
					[68.2203, 47.8704],
					[65.8475, 29.7222],
					[56.8644, 46.5741],
					[67.7119, 61.5741],
					[80.0847, 34.1667],
					[78.2203, 48.7963]
				],
				[
					[20.4237, 68.4259],
					[5, 34.9074],
					[48.5593, 64.9074],
					[19.0678, 96.3889],
					[40.4237, 42.6852],
					[2.7966, 67.5],
					[34.4915, 74.3519],
					[35.8475, 59.3519],
					[21.2712, 82.8704],
					[14.1525, 46.0185]
				]
			],
			4: [
				[
					[45.1695, 20.6481],
					[87.2034, 13.0556],
					[93.8136, 53.0556],
					[15, 22.8704],
					[66.3559, 15.2778],
					[30.4237, 17.3148],
					[31.2712, 37.8704],
					[92.2881, 31.9444],
					[48.2203, 33.9815]
				],
				[
					[68.2203, 47.8704],
					[65.8475, 29.7222],
					[56.8644, 46.5741],
					[67.7119, 61.5741],
					[80.0847, 34.1667],
					[78.2203, 48.7963]
				],
				[
					[20.4237, 68.4259],
					[5, 34.9074],
					[19.0678, 96.3889],
					[2.7966, 67.5],
					[18.0508, 46.0185],
					[21.2712, 82.8704],
					[32.7966, 60.6481],
					[31.6102, 82.6852],
					[10.9322, 80.8333]
				],
				[[45, 63.6111], [38.2203, 49.7222]]
			],
			5: [
				[
					[45.1695, 20.6481],
					[87.2034, 13.0556],
					[93.8136, 53.0556],
					[15, 22.8704],
					[66.3559, 15.2778],
					[30.4237, 17.3148],
					[31.2712, 37.8704],
					[92.2881, 31.9444]
				],
				[[71.9492, 40.0926], [59.9153, 39.1667]],
				[
					[20.4237, 68.4259],
					[5, 34.9074],
					[19.0678, 96.3889],
					[2.7966, 67.5],
					[18.0508, 46.0185],
					[21.2712, 82.8704],
					[32.7966, 60.6481],
					[31.6102, 82.6852]
				],
				[[62.9661, 51.0185]],
				[[45, 63.6111], [38.2203, 49.7222]]
			]
		},
		neutral: [[48.2796, 88.8889], [90.8729, 88.8889]],
		all: [
			[48.5593, 44.1667],
			[94.8305, 62.1296],
			[39.9153, 92.6852],
			[5.1695, 48.9815],
			[90.5932, 11.2037],
			[47.5424, 2.3148],
			[21.1017, 16.0185],
			[66.5254, 73.9815],
			[71.9492, 40.0926],
			[15.339, 73.6111],
			[44.322, 68.4259],
			[68.7288, 7.6852],
			[28.3898, 43.7963],
			[95, 42.3148],
			[39.7458, 22.5],
			[54.8305, 24.537],
			[85.8475, 80.2778],
			[70.9322, 23.9815],
			[66.8644, 57.6852],
			[29.9153, 64.537],
			[10.7627, 33.0556]
		]
	},
	palace: {
		layouts: {
			1: [[
				[49.95, 65.85],
				[17.25, 50.95],
				[82.45, 77.45],
				[87.25, 43.95],
				[49.95, 36.45],
				[17.25, 82.05],
				[49.95, 89.25],
				[68.25, 50.95],
				[32.45, 66.75],
				[31.75, 50.55],
				[67.45, 66.75],
				[86.85, 59.25],
				[70.05, 36.45],
				[18.45, 36.45],
				[18.45, 66.45],
				[79.65, 91.65],
				[72.45, 77.95],
				[50.85, 48.45],
				[29.25, 79.65],
				[29.25, 36.45]
			]],
			2: [[
				[49.95, 42.85],
				[17.25, 50.95],
				[82.75, 49.45],
				[24.25, 25.75],
				[76.45, 24.85],
				[49.95, 26.65],
				[31.75, 50.55],
				[68.25, 50.95],
				[63.75, 29.85],
				[36.25, 30.45],
				[47.25, 55.65],
				[18.45, 38.85],
				[76.05, 37.65],
				[86.85, 37.65]
			], [
				[49.95, 89.25],
				[82.45, 77.45],
				[17.75, 76.95],
				[66.45, 77.25],
				[31.65, 74.85],
				[79.65, 91.65],
				[22.05, 90.45]
			]],
			3: [
				[
					[49.95, 26.65],
					[17.25, 50.95],
					[82.75, 49.45],
					[24.25, 25.75],
					[78.45, 20.85],
					[77.25, 35.25],
					[18.45, 38.85],
					[49.65, 14.85],
					[29.25, 36.45]
				],
				[
					[49.95, 42.85],
					[64.05, 24.45],
					[35.25, 24.45],
					[65.25, 50.85],
					[36.45, 48.45],
					[50.85, 55.65]
				],
				[
					[49.95, 89.25],
					[82.45, 77.45],
					[17.75, 76.95],
					[66.45, 77.25],
					[31.65, 74.85],
					[79.65, 91.65],
					[22.05, 90.45]
				]
			],
			4: [
				[
					[49.95, 26.65],
					[82.75, 49.45],
					[19.75, 31.15],
					[78.45, 20.85],
					[77.25, 35.25],
					[49.65, 14.85],
					[24.45, 19.65],
					[30.45, 35.25]
				],
				[[17.25, 50.95], [28.25, 49.75]],
				[
					[49.95, 42.85],
					[64.05, 24.45],
					[35.25, 24.45],
					[65.25, 50.85],
					[47.25, 55.65]
				],
				[
					[49.95, 89.25],
					[82.45, 77.45],
					[17.75, 76.95],
					[66.45, 77.25],
					[31.65, 74.85],
					[79.65, 91.65],
					[22.05, 90.45]
				]
			],
			5: [
				[
					[49.95, 26.65],
					[81.45, 30.95],
					[19.75, 31.15],
					[86.85, 56.85],
					[87.25, 43.95],
					[76.05, 18.45],
					[49.65, 14.85],
					[24.45, 19.65]
				],
				[[17.25, 50.95], [28.25, 49.75]],
				[
					[49.95, 42.85],
					[64.05, 24.45],
					[35.25, 24.45],
					[65.25, 50.85],
					[47.25, 55.65]
				],
				[[75.95, 52.75]],
				[
					[49.95, 89.25],
					[82.45, 77.45],
					[17.75, 76.95],
					[66.45, 77.25],
					[31.65, 74.85],
					[79.65, 91.65],
					[22.05, 90.45]
				]
			]
		},
		neutral: [[5, 15], [5, 85]],
		all: [
			[49.95, 65.85],
			[49.95, 26.65],
			[87.25, 43.95],
			[17.25, 50.95],
			[82.45, 77.45],
			[49.95, 94.65],
			[22.45, 84.35],
			[24.25, 25.75],
			[76.45, 24.85],
			[49.95, 42.85],
			[68.25, 50.95],
			[22.45, 69.35],
			[31.75, 50.55],
			[67.45, 66.75],
			[63.75, 29.85],
			[36.25, 30.45],
			[77.45, 67.45],
			[72.45, 77.95],
			[32.45, 66.75]
		]
	}
};
F.town = d["old-town-inland"].anchors;
//#endregion
//#region src/ui/qianchuang-map-layout.js
var Ee = (e, t, n, r) => ({
	x: e,
	y: t,
	w: n,
	h: r
}), De = (e) => Ee(e.x, e.y, e.w, Math.min(e.h * .55, Math.max(5, e.h * .32)));
function I(e, t, n) {
	let r = Math.min(e.length, Math.max(1, Math.round(Math.sqrt(e.length * t.w * n / t.h)))), i = Math.ceil(e.length / r);
	return e.map((e, n) => ({
		id: e,
		x: t.x + t.w * (n % r + .5) / r,
		y: t.y + t.h * (Math.floor(n / r) + .5) / i
	}));
}
function L(e, t, n) {
	let r = I(e, t, n);
	if (e.length === 2) {
		let e = t.w * n > t.h ? "x" : "y", i = e === "x" ? t.w : t.h;
		r.forEach((n, r) => {
			n[e] = t[e] + i * (r ? .85 : .15);
		});
	}
	return r;
}
var R = (e, t, n) => e.length <= t.length ? e.map((e, n) => ({
	id: e,
	x: t[n][0],
	y: t[n][1]
})) : n();
function Oe(e) {
	let t = String(e?.displayName ?? "").normalize("NFKC").toLocaleLowerCase();
	if (!/室外|露天|\boutdoor\b/u.test(t) && /室|\b(?:office|laboratory|lab|classroom|restroom)\b/u.test(t) || /室内|室內|楼|館|馆|堂|宿舍|厅|廳|店|\b(?:library|gym|gymnasium|hall|building|dormitory|shop|indoor|canteen|cafeteria)\b/u.test(t)) return "building";
	for (let [e, n] of [
		["equestrian", /马术|馬術|\bequestrian\b/u],
		["tennis", /网球|網球|\btennis\b/u],
		["soccer", /足球|\b(?:soccer|football)\b/u],
		["basketball", /篮球|籃球|\bbasketball\b/u],
		["baseball", /棒球|\bbaseball\b/u],
		["athletics", /跑道|田径|田徑|\b(?:running track|athletics)\b/u]
	]) if (n.test(t)) return e;
	return /操场|操場|运动场|運動場|体育场|體育場|球场|球場|\bsports field\b/u.test(t) ? "any" : "ground";
}
function z(e, t, n, r, i, a, o = []) {
	if (!n) return R(e, t, a);
	let s = (e) => o.every((t) => e[0] < t.x || e[0] > t.x + t.w || e[1] < t.y || e[1] > t.y + t.h), c = (e) => i.length ? Math.min(...i.map((t) => Math.max(Math.abs(e[0] - t[0]), Math.abs(e[1] - t[1])))) : 100, l = /* @__PURE__ */ new Map(), u = (e) => e === "ground" ? 2 : +(e === "building"), d = e.map((e, t) => ({
		id: e,
		index: t,
		use: Oe(r?.get(e))
	})).sort((e, t) => u(e.use) - u(t.use) || e.index - t.index);
	for (let { id: e, use: t } of d) {
		let r = [...n.ground, ...n.outdoorBackup], a = t === "building" ? [
			n.building,
			n.nearBuilding,
			r,
			n.backup
		] : t === "ground" ? [r] : [n.sports[t] ?? [], r], o = (e) => !i.some((t) => e[0] === t[0] && e[1] === t[1]), u;
		for (let e of a) {
			let t = e.filter((e) => s(e) && o(e));
			if (t.length) {
				u = t.find((e) => c(e) >= 9.3) ?? t.sort((e, t) => c(t) - c(e))[0];
				break;
			}
		}
		u ??= a.flat().find(s), l.set(e, {
			id: e,
			x: u[0],
			y: u[1]
		}), i.push(u);
	}
	return e.map((e) => l.get(e));
}
function ke(e, t, n = null) {
	let r = d[e]?.regions ?? h[e] ?? h.modern, i = d[e] ? d[e].width / d[e].height : 1, a = t.filter((e) => e.entityId), o = Math.min(5, a.length), s = d[e]?.anchors ?? F[e] ?? F.modern, c = d[e]?.family === "campus" ? s.placements : null, l = [], u = a.length > 0 && a.every((e) => !e.siteIds.length) && t.some((e) => !e.entityId && e.siteIds.length), f = t.filter((e) => !e.entityId).reduce((e, t) => e + t.siteIds.length, 0), p = o > 0 && f > s.neutral.length, m = p ? Math.min(5, o + 1) : o, g = (r.layouts[m] ?? []).map((e, t) => ({
		...e,
		slots: s.layouts[m][t],
		placement: c?.layouts?.[m]?.[t]
	})).sort((e, t) => t.inset.w * t.inset.h - e.inset.w * e.inset.h), _ = p ? g.shift() : null;
	if (_) {
		let e = [...g].sort((e, t) => t.slots.length - e.slots.length || t.inset.w * t.inset.h - e.inset.w * e.inset.h), t = [];
		a.slice(0, g.length).map((e, t) => ({
			group: e,
			index: t
		})).sort((e, t) => t.group.siteIds.length - e.group.siteIds.length).forEach(({ index: n }) => {
			t[n] = e.shift();
		}), g = t;
	}
	let v = u ? g.map((e) => De(e.inset)) : [], y = t.filter((e) => !e.entityId || a.indexOf(e) >= g.length).flatMap((e) => e.siteIds), b = u ? Ee(12, 12, 76, 76) : _?.inset ?? (o ? r.neutral : Ee(12, 12, 76, 76)), x = u ? s.all.filter(([e, t]) => v.every((n) => e < n.x || e > n.x + n.w || t < n.y || t > n.y + n.h)) : _?.slots ?? (o ? s.neutral : s.all), S = u || !o ? c?.all : _?.placement ?? c?.neutral, C = c ? null : new Map(R(y, x, () => L(y, b, i)).map((e) => [e.id, e])), w = 0, T = t.map((e) => {
		if (!e.entityId || w >= g.length) return {
			...e,
			contour: null,
			contours: [],
			inset: b,
			labelBox: null,
			points: C ? e.siteIds.map((e) => C.get(e)) : []
		};
		let { contours: t, inset: r, slots: a, placement: o } = g[w++], s = De(r), c = s.h, d = c + (r.h - c) * .15, f = Ee(r.x, r.y + d, r.w, r.h - d);
		return {
			...e,
			contour: u ? null : t[0],
			contours: u ? [] : t,
			inset: r,
			labelBox: s,
			points: z(e.siteIds, a, o, n, l, () => I(e.siteIds, f, i))
		};
	});
	if (c) {
		C = new Map(z(y, x, S, n, l, () => L(y, b, i), v).map((e) => [e.id, e]));
		for (let e of T) e.labelBox || (e.points = e.siteIds.map((e) => C.get(e)));
	}
	return T;
}
//#endregion
//#region src/ui/qianchuang-map-loader.js
function Ae({ moduleUrl: e = import.meta.url, fetchImpl: t = globalThis.fetch } = {}) {
	let n = new URL(e), r = new URL(n.pathname.includes("/src/ui/") ? "../../assets/maps-library/" : "../assets/maps-library/", n), i = /* @__PURE__ */ new Map();
	return (e) => {
		let n = d[e];
		if (!n) throw Error("底图不可用。");
		return ae("generic", n, () => {
			if (!i.has(e)) {
				let a = Promise.resolve().then(() => t(new URL(n.file + "?v=" + n.sha256.slice(0, 16), r).href)).then((e) => {
					if (!e.ok) throw Error("底图暂时无法读取。");
					return e.text();
				}).catch((t) => {
					throw i.delete(e), t;
				});
				i.set(e, a);
			}
			return i.get(e);
		});
	};
}
//#endregion
//#region src/ui/qianchuang-facilities.js
var B = (e) => String(e ?? "").normalize("NFKC").toLocaleLowerCase(), je = (e) => e.replace(/([a-z0-9])([A-Z])/gu, "$1 $2").replace(/([A-Z])([A-Z][a-z])/gu, "$1 $2").split(/\s+/u), Me = new Map(s.map((e) => [B(e).replace(/[\s_-]+/gu, ""), e])), Ne = Math.max(...s.map((e) => je(e).length)), Pe = /* @__PURE__ */ new Set([
	"X",
	"Copy",
	"CopyCheck",
	"CopyPlus",
	"Save",
	"SaveAll",
	"Undo",
	"Undo2",
	"Redo",
	"Redo2",
	"Import",
	"Export",
	"Download",
	"Upload",
	"Search",
	"Menu",
	"Settings",
	"Check",
	"Plus",
	"Minus",
	"Delete",
	"RefreshCw",
	"RefreshCcw"
]), V = [
	"bath",
	"laundry",
	"kitchen",
	"dining",
	"rest",
	"storage",
	"work"
], H = new Map(V.map((e) => [N(e), e])), U = i.flatMap((e) => e.terms.map((t) => ({
	...e,
	term: B(t),
	icon: N(e.icon)
}))), Fe = /独立(?:且)?(?:干湿分离)?(?:的)?(?:卫浴|浴室|卫生间)(?:空间)?/gu, Ie = /计划|打算|准备|想要|希望|将来|将要|拟建|待装|如果|临时|\b(?:planned|planning|proposed)\b/iu, Le = /(没有|不设|未配备|未设置|不提供|未安装|未装|缺少|尚无|并无|不含|设有|配有|备有|带有|装有|放有|拥有|配备|有|走进|走向|走到|前往|来到|进入|正在|寻找|坐在|躺在|站在|清洗|使用|睡在|拿起|去|\bwithout\b|\bno\b)/giu, Re = /^(?:没有|不设|未配备|未设置|不提供|未安装|未装|缺少|尚无|并无|不含|without|no)$/iu, ze = /^(?:设有|配有|备有|带有|装有|放有|拥有|配备|有)$/u;
function Be(e, t, n) {
	if (Ie.test(e)) return "uncertain";
	let r = n;
	for (let t of e.matchAll(Le)) r = Re.test(t[0]) ? "negative" : ze.test(t[0]) ? "positive" : "uncertain";
	return /无\s*$/u.test(e) && (r = "negative"), /^(?:并)?(?:不存在|缺失|未安装|未建成|未配备|尚未安装)|^\s*not\s+(?:installed|available)/iu.test(t.trim()) ? "negative" : Ie.test(t.trim().split(/[、和与及]/u)[0]) && /^(?:计划|打算|准备|将|拟|待)/u.test(t.trim()) ? "uncertain" : r;
}
function W(e) {
	let t = B(e), n = [];
	for (let e of U) {
		let r = t.indexOf(e.term);
		for (; r >= 0;) {
			let i = r + e.term.length;
			e.term === "床" && /[头边柜单]/u.test(t[i] ?? "") || n.push({
				...e,
				start: r,
				end: i,
				chinese: !0,
				label: e.term === "独卫" ? "独立卫浴" : e.label
			}), r = t.indexOf(e.term, i);
		}
	}
	for (let t of e.matchAll(Fe)) n.push({
		icon: N("bath"),
		key: "bath",
		label: "独立卫浴",
		start: t.index,
		end: t.index + t[0].length,
		chinese: !0
	});
	let r = [...e.matchAll(/[A-Za-z][A-Za-z0-9]*(?:[-_][A-Za-z0-9]+)*/gu)];
	for (let t = 0; t < r.length; t++) for (let i = 1; i <= Ne && t + i <= r.length; i++) {
		let a = r[t], o = r[t + i - 1], s = a.index, c = o.index + o[0].length, l = e.slice(s, c);
		if (!/^[A-Za-z0-9\s_-]+$/u.test(l)) break;
		let u = Me.get(B(l).replace(/[\s_-]+/gu, ""));
		!u || u.length === 1 || Pe.has(u) || n.push({
			icon: N(u),
			key: u,
			label: je(u).join(" "),
			start: s,
			end: c,
			chinese: !1
		});
	}
	n.sort((e, t) => e.start - t.start || t.end - t.start - (e.end - e.start) || Number(t.chinese) - Number(e.chinese));
	let i = [];
	for (let e of n) i.some((t) => t.start <= e.start && t.end >= e.end) || i.push(e);
	return i;
}
function G(e) {
	let t = /* @__PURE__ */ new Map(), n = 0;
	for (let r of e.filter((e) => e.kind === void 0 || e.kind === "stable")) for (let e of String(r.text ?? "").split(/[，,。；;！？\n]|但是|不过|但/gu)) {
		let r = W(e), i = "positive", a = 0;
		for (let o = 0; o < r.length; o++) {
			let s = r[o];
			i = Be(e.slice(a, s.start), e.slice(s.end, r[o + 1]?.start), i);
			let c = t.get(s.icon) ?? [];
			c.push({
				...s,
				status: i,
				order: n++
			}), t.set(s.icon, c), a = s.end;
		}
	}
	return t;
}
function Ve(e = [], t = []) {
	let n = G(e), r = G(t), i = [];
	for (let e of /* @__PURE__ */ new Set([...n.keys(), ...r.keys()])) {
		let t = (n.get(e) ?? r.get(e)).filter((e) => e.status === "positive");
		if (!t.length) continue;
		let a = [...t].sort((e, t) => Number(t.chinese) - Number(e.chinese) || t.end - t.start - (e.end - e.start) || e.order - t.order)[0];
		i.push({
			key: H.get(e) ?? a.key,
			label: a.label,
			order: Math.min(...t.map((e) => e.order))
		});
	}
	return i.sort((e, t) => {
		let n = V.indexOf(e.key), r = V.indexOf(t.key);
		return (n < 0 ? V.length : n) - (r < 0 ? V.length : r) || e.order - t.order;
	}).map(({ key: e, label: t }) => ({
		key: e,
		label: t
	}));
}
//#endregion
//#region src/ui/qianchuang-view.js
var He = Object.freeze({
	modern: "modern-inland",
	town: "old-town-inland",
	palace: "palace-axial",
	"modern-town": "modern-town-plain",
	"old-town": "old-town-plain",
	"sci-fi": "sci-fi-linear"
}), Ue = /* @__PURE__ */ new Set([
	"modern-inland",
	"modern-coast",
	"modern-radial",
	"modern-town-plain",
	"modern-town-river",
	"modern-town-coast",
	"old-town-inland",
	"old-town-river",
	"old-town-coast",
	"old-town-plain",
	"terrain-forest",
	"terrain-coast",
	"terrain-mountain",
	"terrain-coast-relief",
	"terrain-desert",
	"terrain-snow",
	"palace-axial",
	"palace-courtyard-garden",
	"palace-courtyard-honmaru",
	"campus-compact",
	"campus-garden",
	"campus-university"
]), We = (e) => String(e ?? "").replace(/\s+/gu, " ").trim();
function Ge(e = []) {
	let t = /* @__PURE__ */ new Map();
	for (let n of e) {
		let e = We(n.text).replace(/[。.]$/u, "").trimEnd();
		if (!e) continue;
		let r = JSON.stringify([
			n.kind ?? null,
			n.referencePlaceEntityIds ?? [],
			e
		]), i = t.get(r);
		(!i || (n.sourceAssistantSeq ?? 0) > (i.sourceAssistantSeq ?? 0)) && t.set(r, n);
	}
	return [...t.values()];
}
var Ke = ({ mapLevel: e = null, parentRole: t = null } = {}) => [
	"city",
	"country",
	"scope"
].includes(e) ? "area" : ["site", "interior"].includes(t) ? "interior" : "site";
function qe({ runtime: e, settings: t, sessionStateProvider: n = null, prepareSession: i = null, dialog: s = null, userAvatarProvider: c = () => null, moduleUrl: f, sanitizeMapSvg: m, loadCityMap: h = le({ moduleUrl: f }), loadGenericMap: g = Ae({ moduleUrl: f }), documentRef: _ = globalThis.document } = {}) {
	if (!e || [
		"getQianchuangSnapshot",
		"prepareCurrent",
		"subscribe"
	].some((t) => typeof e[t] != "function")) throw TypeError("千窗 runtime 无效");
	let v = o(_), y = (e, t) => {
		String(e?.className ?? "").split(/\s+/u).includes("qqj-window-operation-menu") && v[t](e);
		for (let n of e?.children ?? []) y(n, t);
	}, b = null, x = !1, S = null, C = null, w = 0, T = null, E = null, D = null, ee, O, te, k, ae, A, se, ce, j, de, fe, me, M, ye, N, be, P, Se, Ce, F = "modern", Ee = !1, De = null, I = e.getQianchuangSnapshot(), L = /* @__PURE__ */ new Map(), R = /* @__PURE__ */ new Set(), Oe = !1, z = /* @__PURE__ */ new Map(), B = /* @__PURE__ */ new Map(), je = /* @__PURE__ */ new Map(), Me = null, Ne = null, Pe, V = null, H = null, U = "", Fe = null, Ie = null, Le = null, Re = null, ze = "", Be = null, W = null, G = null, qe = null, Je = /* @__PURE__ */ new Map(), Ye = null, Xe = null, Ze = null, Qe = null, $e = 0, et = null, K = null, tt = null, nt = null, rt = re(), it = null, at = null, q = () => W?.sheets.find((e) => e.id === G), ot = (e) => {
		let t = qe ?? I, n = q()?.rootPlaceId ?? q()?.cityId, r = n && !t.places.some((e) => ["area", "site"].includes(e.mapRole)), i = ve(t, e === void 0 && r ? n : e);
		return e === void 0 && n && !i.groups.some((e) => e.entityId || e.siteIds.length) ? ve(t, n) : i;
	}, J = (e, t = "", n = "") => {
		let r = _.createElement(e);
		return r.className = t, n && (r.textContent = n), r;
	}, Y = (e, t, n) => {
		let r = J("button", e, t);
		return r.type = "button", r.addEventListener("click", n), r;
	}, X = null, Z = (e, t = {}) => {
		let n = _.createElementNS("http://www.w3.org/2000/svg", e);
		for (let [e, r] of Object.entries(t)) n.setAttribute(e, String(r));
		return n;
	};
	function st(e, t) {
		e.progress = t;
		let n = e.small.map((n, r) => (r ? "L" : "M") + n.map((n, i) => (n + (e.large[r][i] - n) * t).toFixed(3)).join(",")).join("") + "Z";
		e.outline.setAttribute("d", n), e.clipShape.setAttribute("d", n), e.outline.style.fill = `color-mix(in srgb,var(--panel) ${Math.min(100, t * 140)}%,var(--knot))`, e.outline.style.stroke = `color-mix(in srgb,var(--knot) ${t * 100}%,var(--panel))`;
		let r = Math.max(0, Math.min(1, (t - .35) / .6));
		e.image.style.opacity = String(e.ready ? r : 0), e.fallback.style.opacity = String(e.ready ? 0 : r), e.hole.style.opacity = String(Math.max(0, 1 - t * 3)), e.layer.hidden = t === 0 && !e.open, e.symbol.style.visibility = e.layer.hidden ? "" : "hidden";
	}
	function ct(e, t, n = !1) {
		let r = _.defaultView;
		if (e.open = t, e.marker.setAttribute("aria-expanded", String(t)), e.marker.setAttribute("data-avatar-open", String(t)), e.marker.setAttribute("aria-label", `${kt()}，${t ? "收起" : "展开"}用户头像`), e.frame && r?.cancelAnimationFrame(e.frame), e.frame = 0, st(e, e.progress), n || !r?.requestAnimationFrame || r.matchMedia?.("(prefers-reduced-motion:reduce)").matches) {
			st(e, +!!t);
			return;
		}
		let i = e.progress, a = +!!t, o = t ? 260 : 240, s = r.performance.now(), c = (t) => {
			let n = Math.min(1, (t - s) / o);
			st(e, i + (a - i) * (1 - (1 - n) ** 3)), e.frame = n < 1 ? r.requestAnimationFrame(c) : 0;
		};
		e.frame = r.requestAnimationFrame(c);
	}
	function Q(e = !1, t = !1) {
		X && (ct(X, !1, e), t && X.marker.focus?.({ preventScroll: !0 }));
	}
	function lt(e) {
		if (X?.marker === e && X.open) {
			Q();
			return;
		}
		X?.marker !== e && Q(!0);
		let t = e.children[0], n = t.getBoundingClientRect(), r = j.getBoundingClientRect(), i = e.getBoundingClientRect(), a = n.width, o = n.left + n.width / 2 - r.left, s = n.top + n.height * 22 / 24 - r.top;
		if (X?.marker !== e) {
			let n = J("span", "qqj-window-user-avatar"), r = Z("svg", { "aria-hidden": "true" }), i = Z("path", { class: "qqj-window-user-avatar-outline" }), o = Z("image", {
				class: "qqj-window-user-avatar-image",
				width: 80,
				height: 80,
				preserveAspectRatio: "xMidYMid slice"
			}), s = Z("svg", {
				class: "qqj-window-user-avatar-fallback",
				width: 36,
				height: 36,
				viewBox: "0 0 24 24"
			}), c = Z("circle", {
				cx: 0,
				cy: -12 * a / 24,
				r: 3 * a / 24
			}), l = Z("defs"), u = Z("clipPath", {
				id: "qqj-window-user-avatar-clip",
				clipPathUnits: "userSpaceOnUse"
			}), d = Z("path"), f = Z("g", { "clip-path": "url(#qqj-window-user-avatar-clip)" });
			u.append(d), l.append(u), s.innerHTML = xe("place"), f.append(o, s), r.append(l, i, f, c), n.append(r), e.append(n), X = {
				marker: e,
				symbol: t,
				layer: n,
				svg: r,
				outline: i,
				clipShape: d,
				image: o,
				fallback: s,
				hole: c,
				small: [],
				large: [],
				open: !1,
				progress: 0,
				frame: 0,
				ready: !1,
				url: null,
				failed: !1
			};
			let p = X;
			o.addEventListener("load", () => {
				p.ready = !0, p.failed = !1, st(p, p.progress);
			}), o.addEventListener("error", () => {
				p.ready = !1, p.failed = !0, st(p, p.progress);
			});
		}
		let l = X, u = s >= 114 ? "up" : r.height - s >= 114 ? "down" : o < r.width / 2 ? "right" : "left", d = u === "right" || u === "left" ? Math.max(52, Math.min(r.height - 52, s)) - s : Math.max(52, Math.min(r.width - 52, o)) - o, f = u === "left" ? -d : d, p = Math.max(f - 25, Math.min(f + 25, 0)), m = (e, t) => u === "up" ? [e, t] : u === "down" ? [e, -t] : u === "right" ? [-t, e] : [t, -e];
		l.layer.style.left = `${n.left + n.width / 2 - i.left}px`, l.layer.style.top = `${n.top + n.height * 22 / 24 - i.top}px`;
		let h = Z("path", { d: "M20 10c0 4.993-5.539 10.193-7.399 11.799a1 1 0 0 1-1.202 0C9.539 20.193 4 14.993 4 10a8 8 0 0 1 16 0Z" }), g = Z("path", { d: `M${f + 48} -62 L${f + 48} -28 Q${f + 48} -14 ${f + 34} -14 L${p + 9} -14 L0 0 L${p - 9} -14 L${f - 34} -14 Q${f - 48} -14 ${f - 48} -28 L${f - 48} -96 Q${f - 48} -110 ${f - 34} -110 L${f + 34} -110 Q${f + 48} -110 ${f + 48} -96 Z` }), _ = (e, t) => {
			let n = e.getTotalLength();
			return Array.from({ length: 120 }, (r, i) => t(e.getPointAtLength(n * i / 120)));
		}, v = (e) => {
			let t = 0;
			for (let n = 1; n < e.length; n++) e[n][0] ** 2 + e[n][1] ** 2 < e[t][0] ** 2 + e[t][1] ** 2 && (t = n);
			let n = e.slice(t).concat(e.slice(0, t));
			return n[0] = [0, 0], n;
		};
		l.small = v(_(h, (e) => [(e.x - 12) * a / 24, (e.y - 22) * a / 24])), l.large = v(_(g, (e) => m(e.x, e.y)));
		let y = (e) => e.reduce((t, n, r) => {
			let i = e[(r + 1) % e.length];
			return t + n[0] * i[1] - n[1] * i[0];
		}, 0);
		Math.sign(y(l.small)) !== Math.sign(y(l.large)) && (l.large = [l.large[0], ...l.large.slice(1).reverse()]);
		let b = [...l.small, ...l.large], x = Math.min(...b.map((e) => e[0])) - 4, S = Math.min(...b.map((e) => e[1])) - 4, C = Math.max(...b.map((e) => e[0])) - x + 4, w = Math.max(...b.map((e) => e[1])) - S + 4;
		l.svg.setAttribute("viewBox", `${x} ${S} ${C} ${w}`);
		for (let [e, t] of Object.entries({
			left: x,
			top: S,
			width: C,
			height: w
		})) l.svg.style[e] = `${t}px`;
		l.hole.setAttribute("cy", String(-12 * a / 24));
		let T = m(f, -62);
		l.image.setAttribute("x", String(T[0] - 40)), l.image.setAttribute("y", String(T[1] - 40)), l.fallback.setAttribute("x", String(T[0] - 18)), l.fallback.setAttribute("y", String(T[1] - 18));
		let E = null;
		try {
			E = c();
		} catch {}
		E = typeof E == "string" ? E.trim() : "", (E !== l.url || l.failed) && (l.url = E, l.ready = !1, l.failed = !1, E && l.image.setAttribute("href", E)), ct(l, !0);
	}
	function ut() {
		if (!q() || !H?.groups.some((e) => e.entityId || e.siteIds.length)) {
			Xe = null, ce.hidden = !0, j.replaceChildren(de, fe, me), M.replaceChildren(), M.hidden = !0;
			return;
		}
		ce.hidden = !1;
		let e = oe[q()?.assetId], t = d[F], n = e ?? t ?? p[F], r = T + ":" + G + ":" + (e?.id ?? F);
		if (Xe === r) return;
		Xe = r;
		let i = nt?.key === r, a = i ? nt.node : J("div", "qqj-window-geometry");
		j.style.setProperty("--qqj-window-map-aspect", "1"), j.style.setProperty("--qqj-window-map-width", "100%"), j.setAttribute("data-basemap", e?.id ?? F), j.setAttribute("data-map-mode", e ? "real" : "generic"), j.setAttribute("data-map-library", String(!e && !!t)), j.replaceChildren(a, de, fe, me), M.replaceChildren(), M.hidden = !e && F !== "modern" && !Ue.has(t?.id), M.hidden || (M.textContent = "© OpenStreetMap contributors · ODbL"), !i && (e || t ? (a.setAttribute("aria-busy", "true"), (e ? h(e.id) : g(t.id)).then((e) => {
			Xe === r && j.children[0] === a && (a.innerHTML = e, a.querySelector("svg")?.setAttribute("preserveAspectRatio", "xMidYMid meet"), a.setAttribute("aria-busy", "false"), nt = {
				key: r,
				node: a
			});
		}, () => {
			Xe === r && j.children[0] === a && (a.textContent = e ? "城市底图暂时无法读取，可继续浏览地点资料。" : "底图暂时无法读取，可继续浏览地点资料。", a.setAttribute("aria-busy", "false"));
		})) : (a.innerHTML = `<svg viewBox="0 0 ${n.width} ${n.height}" preserveAspectRatio="xMidYMid meet" aria-hidden="true">${n.markup}</svg>`, nt = {
			key: r,
			node: a
		}));
	}
	function dt(e) {
		W?.sheets.some((t) => t.id === e) && (Q(!0), G = e, Pe = void 0, U = "", k.value = "", E = null, R.clear(), Oe = !1, Me = null, D = null, $());
	}
	function ft() {
		Qe?.parentNode === Ye && ($e = Number(Qe.scrollLeft) || 0);
		let e = (e) => {
			let t = W.sheets.find((t) => t.id === e);
			for (; t?.parentSheetId;) t = W.sheets.find((e) => e.id === t.parentSheetId);
			return t?.id;
		}, t = I.userPosition?.isCurrent === !0 ? e(W.placeSheets.get(I.userPosition.placeEntityId)) : null, n = W.sheets.filter((e) => !e.parentSheetId), r = e(G);
		if (t) {
			let e = n.findIndex((e) => e.id === t);
			e > 0 && n.unshift(...n.splice(e, 1));
		}
		if (t && t !== et && ($e = 0, et = t), Qe = null, Ye.replaceChildren(), Ye.hidden = n.length < 2, ee.setAttribute("data-city-sheet", G ?? ""), Ye.hidden) return;
		let i = /* @__PURE__ */ new Map();
		for (let e of n) i.set(e.label, (i.get(e.label) ?? 0) + 1);
		let a = J("nav", "qqj-profile-switcher qqj-window-city-switcher");
		a.setAttribute("aria-label", "地图");
		for (let e of n) {
			let t = L.get(e.rootPlaceId), n = t && i.get(e.label) > 1 ? xt(t) : e.label, o = Y("qqj-profile-tab qqj-window-city-tab" + (e.id === r ? " active" : ""), n, () => dt(e.id));
			o.setAttribute("data-city-sheet-target", e.id), o.setAttribute("aria-pressed", String(e.id === r)), a.append(o);
		}
		Ye.append(a), a.scrollLeft = $e, $e = Number(a.scrollLeft) || 0, Qe = a, a.addEventListener("scroll", () => {
			Qe === a && ($e = Number(a.scrollLeft) || 0);
		});
	}
	function pt(e) {
		if (T === e) return;
		x && !(Ee && T === null && e !== null) && (w++, Ee = !1, De = null), mt(), Fe?.abort(), Q(!0), X = null, K = null, tt = null, Ze = null, nt = null, it = null, at = null, T = e, W = null, G = null, qe = null, Je = /* @__PURE__ */ new Map(), Xe = null, Qe = null, $e = 0, et = null, E = null, D = null, R = /* @__PURE__ */ new Set(), Oe = !1, U = "", k && (k.value = ""), Pe = void 0, V = null, H = null, Me = null, Ne = null, L = /* @__PURE__ */ new Map();
		let n = t?.get?.()?.qianchuangBasemaps?.[T];
		F = He[p[n] ? n : "modern"], ut();
	}
	function mt() {
		clearTimeout(Be), Be = null, ze = "";
	}
	function ht(e) {
		mt();
		let t = e.placedCount ?? 0, n = Math.max(0, (e.hierarchyCount ?? 0) - t), r = [
			e.mergedCount && `合并 ${e.mergedCount} 处`,
			n && `调整 ${n} 处归属`,
			(e.updatedCount || e.addedCount || e.mapChanged) && "更新资料",
			e.prunedCount && `清理 ${e.prunedCount} 处`
		].filter(Boolean), i = t || e.unassignedCount ? `归位 ${t} 处${e.unassignedCount ? `，余 ${e.unassignedCount} 处未归属` : ""}` : "";
		ze = [i || "整理完成", r.join("、") || (i ? "" : "无变化")].filter(Boolean).join(" · "), $(), Be = setTimeout(() => {
			mt(), x && $();
		}, 8e3);
	}
	function gt(e, t) {
		let n = e.manualDescription ? [] : e.worldInfoDescriptions ?? [], r = e.facilities?.map(({ icon: e, label: t }) => ({
			key: e,
			label: t
		})) ?? Ve(e.features, n), i = /* @__PURE__ */ new Set();
		if (r.length) {
			let e = J("div", "qqj-window-tags");
			for (let t of r) {
				let n = J("span", "qqj-window-tag"), r = J("span", "qqj-window-tag-icon");
				r.innerHTML = xe(t.key), n.append(r, J("span", "", t.label)), e.append(n);
			}
			t.append(e);
		}
		for (let r of [e.features, n]) for (let e of r) {
			let n = We(e.text);
			n && !i.has(n) && (i.add(n), t.append(J("p", "qqj-window-copy", e.text)));
		}
		for (let n of Ge(e.relations)) !n.referencePlaceEntityIds?.length && i.has(We(n.text)) || t.append(J("p", "qqj-window-copy", n.text));
	}
	function _t(t) {
		let n = v.register(J("details", "qqj-profile-menu qqj-window-operation-menu"));
		n.setAttribute("data-place-menu", t.entityId), n.addEventListener("click", (e) => e.stopPropagation?.());
		let i = J("summary", "qqj-profile-menu-toggle", "⋮");
		i.setAttribute("aria-label", `${t.displayName}操作`);
		let a = J("div", "qqj-profile-menu-pop"), o = Y("qqj-profile-menu-action qqj-window-edit", "编辑", (e) => {
			e?.preventDefault?.(), e?.stopPropagation?.(), n.open = !1, Et(t);
		});
		o.setAttribute("data-edit-place", t.entityId);
		let c = Y("qqj-profile-menu-action danger qqj-window-remove", "删除", async (i) => {
			i?.preventDefault?.(), i?.stopPropagation?.(), n.open = !1;
			let a = e.getPlaceEditContext(t.entityId);
			if (await s.confirm({
				title: "删除地点",
				body: `删除“${t.displayName}”已有资料？下级地点会保留为顶层地点。`,
				confirmText: "删除",
				danger: !0
			})) try {
				await e.deletePlace(t.entityId, a);
			} catch (e) {
				await s.info?.({
					title: "删除失败",
					body: r(e, { fallback: "地点删除失败，请重试。" })
				});
			}
		});
		c.setAttribute("data-place-delete", t.entityId), c.disabled = !e.deletePlace || !s?.confirm;
		let l = Y("qqj-profile-menu-action qqj-window-set-top-level", "设为顶层地点", async (i) => {
			i?.preventDefault?.(), i?.stopPropagation?.(), n.open = !1;
			try {
				await e.savePlace(t.entityId, { parentEntityId: null }, e.getPlaceEditContext(t.entityId));
			} catch (e) {
				await s.info?.({
					title: "设置失败",
					body: r(e, { fallback: "地点保存失败，请重试。" })
				});
			}
		});
		l.setAttribute("data-place-top-level", t.entityId), a.append(o);
		for (let [r, i, o] of [[
			"move",
			"移动到",
			e.movePlace
		], [
			"merge",
			"合并到",
			e.mergePlaces && e.previewPlaceMerge
		]]) {
			if (!o) continue;
			let e = Y("qqj-profile-menu-action", i, (e) => {
				e?.preventDefault?.(), e?.stopPropagation?.(), n.open = !1, Tt(t, r);
			});
			e.disabled = I.status !== "ready", e.setAttribute(`data-place-${r}`, t.entityId), a.append(e);
		}
		return a.append(l, c), n.append(i, a), n;
	}
	function vt() {
		return it !== I.places && (it = I.places, at = we(I.places, {
			rootIds: I.mapRootIds,
			unassignedIds: I.unassignedPlaceIds
		})), at;
	}
	function yt(e, t) {
		let n = new Set(t ? [t] : []);
		for (let t of n) for (let r of e.children.get(t) ?? []) n.add(r);
		return n;
	}
	function bt(e) {
		let t = [], n = /* @__PURE__ */ new Set([e]);
		for (let r = L.get(L.get(e)?.parentEntityId); r && !n.has(r.entityId); r = L.get(r.parentEntityId)) n.add(r.entityId), t.unshift(r);
		return t;
	}
	let xt = (e) => [...bt(e.entityId), e].map((e) => e.displayName).join(" / ");
	function St(e, t = L.get(e).displayName) {
		let n = Y("qqj-window-scope-link", t, () => It(e));
		return n.setAttribute("data-place-link", e), n;
	}
	function Ct(e) {
		let t = W.placeSheets.get(e);
		return (L.get(e)?.childEntityIds ?? []).filter((e) => {
			let n = W.placeSheets.get(e);
			return n && n !== t && !Je.has(e);
		}).map((e) => St(e));
	}
	function wt(e, t) {
		if (!t) return "顶层";
		let n = e.label(t);
		return [
			n.path,
			n.name,
			n.hint
		].filter(Boolean).join(" / ");
	}
	function Tt(t, n) {
		let i = n === "merge", o = e.getPlaceEditContext(t.entityId), c = I.unassignedPlaceIds?.includes(t.entityId), l = vt(), u = yt(l, t.entityId), d = w, f = (e) => !u.has(e), p = J("form", "qqj-editor-dialog qqj-profile-form qqj-place-editor"), m = J("section", "qqj-place-change-preview");
		m.setAttribute("aria-live", "polite");
		let h, g, v = {}, y = 0, b = 0, S = Y("secondary-action compact qqj-place-change-choose", "重新选择", () => {
			h = void 0, g = null, v = {}, y = 0, b = 0, m.replaceChildren(), S.hidden = !0, E.node.hidden = !1, E.search.focus?.({ preventScroll: !0 });
		});
		S.hidden = !0;
		let C = (e, t, n, r) => {
			let i = Math.min(t, Math.max(0, Math.ceil(e.length / 24) - 1)), a = J("div", "qqj-place-merge-part");
			for (let t of e.slice(i * 24, (i + 1) * 24)) a.append(n(t));
			if (e.length > 24) {
				let t = J("div", "qqj-place-picker-tools"), n = Y("secondary-action compact", "上一页", () => r(i - 1)), o = Y("secondary-action compact", "下一页", () => r(i + 1));
				n.disabled = i === 0, o.disabled = (i + 1) * 24 >= e.length, t.append(n, J("span", "", `${i * 24 + 1}–${Math.min(e.length, (i + 1) * 24)} / ${e.length}`), o), a.append(t);
			}
			m.append(a);
		}, T = (n, s = null) => {
			if (s === null && (v = {}, y = 0, b = 0), h = n, g = null, E.node.hidden = !0, S.hidden = !1, m.replaceChildren(J("p", "qqj-place-change-summary", `${i ? "保留" : "移入"}：${wt(l, n)}`)), !i) {
				u.size > 1 && m.append(J("p", "settings-hint", `${u.size - 1} 个下级随地点一起移动。`));
				return;
			}
			try {
				g = e.previewPlaceMerge(t.entityId, n, o, s ?? []);
			} catch (e) {
				m.append(J("p", "settings-hint", r(e, { fallback: "无法合并这两个地点。" })));
				return;
			}
			let c = new Set(g.selectedIds), d = /* @__PURE__ */ new Set([t.entityId, ...c]), f = g.suggestions.filter((e) => d.has(e.parentSourceId));
			f.length && (m.append(J("p", "qqj-place-change-summary", "可一并合并的同名下级")), C(f, y, (e) => {
				let r = J("label", "qqj-qianshi-person-choice"), i = J("input");
				return i.type = "checkbox", i.checked = c.has(e.sourceId), i.setAttribute("data-place-merge-child", e.sourceId), i.addEventListener("change", () => {
					if (i.checked) c.add(e.sourceId);
					else {
						c.delete(e.sourceId);
						for (let e of g.suggestions) e.parentSourceId !== t.entityId && !c.has(e.parentSourceId) && (c.delete(e.sourceId), delete v[e.sourceId]);
						delete v[e.sourceId];
					}
					T(n, [...c]);
				}), r.append(i, J("span", "", `${wt(l, e.sourceId)} → ${wt(l, e.targetId)}`)), r;
			}, (e) => {
				y = e, T(n, [...c]);
			}));
			let p = g.transfers.filter((e) => e.childIds.length);
			p.length && (m.append(J("p", "qqj-place-change-summary", "其余下级随原层级移入")), C(p, b, (e) => {
				let t = e.childIds.slice(0, 3).map((e) => l.label(e).name);
				return J("p", "settings-hint", `${t.join("、")}${e.childIds.length > t.length ? `等 ${e.childIds.length} 处` : ""} → ${wt(l, e.targetId)}`);
			}, (e) => {
				b = e, T(n, [...c]);
			}));
			let x = {
				name: "名称",
				description: "描述",
				relations: "方位说明",
				parentEntityId: "所属地点",
				mapLevel: "地图层级",
				mapRole: "地点类型"
			}, w = {
				city: "城市",
				country: "国家",
				scope: "独立地图",
				area: "区域",
				site: "场地",
				interior: "室内"
			};
			for (let e of g.conflicts) {
				let t = J("div", "qqj-place-change-conflict"), n = (t) => e.field === "parentEntityId" ? wt(l, t) : ["mapLevel", "mapRole"].includes(e.field) && Object.hasOwn(w, t) ? w[t] : t === null || t === "" ? "已清空" : t, r = `${x[e.field]} · ${wt(l, e.source)}`;
				if (t.append(J("strong", "", r), J("p", "", `来源：${n(e.before)}`), J("p", "", `保留方：${n(e.after)}`)), e.allowed.length === 1) {
					(v[e.source] ??= {})[e.field] = e.allowed[0], t.append(J("p", "", `合并后保留原归属：${n(e.after)}`)), m.append(t);
					continue;
				}
				let i = [{
					value: "",
					label: "选择如何处理"
				}, ...e.allowed.map((t) => ({
					value: t,
					label: t === "source" ? "采用来源资料" : e.field === "parentEntityId" ? "保留目标归属" : "保留目标资料"
				}))], o = a({
					documentRef: _,
					options: i,
					value: v[e.source]?.[e.field] ?? "",
					ariaLabel: `处理${r}冲突`,
					onChange: (t) => {
						(v[e.source] ??= {})[e.field] = t;
					}
				});
				t.append(o.node), m.append(t);
			}
		}, E = Te({
			index: l,
			documentRef: _,
			eligible: f,
			allowTop: !i,
			suggestions: i ? l.suggest(t.entityId, f) : null,
			onChange: T
		});
		p.append(J("p", "qqj-place-change-summary", `来源：${wt(l, t.entityId)}`), E.node, m, S), s.custom({
			title: i ? "合并地点" : "移动地点",
			content: p,
			confirmText: i ? "确认合并" : "确认移动",
			submit: async () => {
				if (!x || w !== d) throw Error("地点所在聊天已变化，请重新打开。");
				if (h === void 0) throw Error("请先选择地点。");
				if (i) {
					if (!g) throw Error("请重新选择可合并的地点。");
					await e.mergePlaces(g, v);
				} else ((h || null) !== t.parentEntityId || !h && c) && await e.movePlace(t.entityId, h || null, o);
				return x && w === d && ($(), It(i ? h : t.entityId)), !0;
			}
		});
	}
	function Et(t = null) {
		if (!s?.custom || !e.getPlaceEditContext) return;
		let n = e.getPlaceEditContext(t?.entityId ?? null), r = {
			name: t?.displayName ?? "",
			parentEntityId: t?.parentEntityId ?? null,
			description: [...new Set([...t?.features ?? [], ...t?.worldInfoDescriptions ?? []].map((e) => e.text))].join("\n"),
			relations: Ge(t?.relations).map((e) => e.text).join("\n"),
			mapLevel: t ? pe(t) : null,
			mapRole: t?.manualMapRole ? t.mapRole : null
		}, i = {
			...r,
			...t ? {} : { mapRole: Ke() }
		}, o = /* @__PURE__ */ new Set(), c = J("form", "qqj-editor-dialog qqj-profile-form qqj-place-editor"), l = I.unassignedPlaceIds?.includes(t?.entityId), u = !1, d, f = !1, p = () => {
			!t && !u && (i.mapRole = Ke({
				mapLevel: i.mapLevel,
				parentRole: L.get(i.parentEntityId)?.mapRole
			}), d?.setValue(i.mapRole));
		}, m = (e, t, n) => {
			let r = J("label", "qqj-profile-field"), a = J(n, "settings-input");
			return r.append(J("span", "", t)), a.value = i[e], a.setAttribute("data-place-field", e), e === "name" && (a.maxLength = 500), n === "textarea" && (a.rows = e === "description" ? 5 : 3), a.addEventListener("input", () => {
				i[e] = a.value;
			}), r.append(a), c.append(r), a;
		};
		m("name", "名称", "input");
		let h = J("div", "qqj-profile-field");
		h.append(J("span", "", "所属地点"));
		let g = vt(), v = yt(g, t?.entityId), y = Te({
			index: g,
			documentRef: _,
			eligible: (e) => !v.has(e),
			value: r.parentEntityId ?? "",
			label: "所属地点",
			allowTop: !0,
			collapsed: !0,
			onChange: (e) => {
				f = !0, i.parentEntityId = e || null, p();
			}
		});
		y.node.setAttribute("data-place-field", "parentEntityId"), h.append(y.node), c.append(h);
		{
			let e = J("div", "qqj-profile-field qqj-place-level-field");
			e.append(J("span", "", "地图层级"));
			let t = a({
				documentRef: _,
				options: [
					{
						value: "",
						label: "普通地点"
					},
					{
						value: "city",
						label: "城市"
					},
					{
						value: "country",
						label: "国家"
					},
					{
						value: "scope",
						label: "独立地图"
					}
				],
				value: r.mapLevel ?? "",
				ariaLabel: "地图层级",
				showChevron: !1,
				onChange: (e) => {
					i.mapLevel = e || null, p();
				}
			});
			t.node.setAttribute("data-place-field", "mapLevel"), e.append(t.node), c.append(e);
		}
		{
			let e = J("div", "qqj-profile-field");
			e.append(J("span", "", "地点类型"));
			let n = {
				area: "区域",
				site: "场地",
				interior: "室内"
			}, r = t && !t.manualMapRole && n[t.mapRole] ? `自动（当前：${n[t.mapRole]}）` : "自动";
			d = a({
				documentRef: _,
				options: [{
					value: "",
					label: r
				}, ...Object.entries(n).map(([e, t]) => ({
					value: e,
					label: t
				}))],
				value: i.mapRole ?? "",
				ariaLabel: "地点类型",
				showChevron: !1,
				onSelect: (e) => {
					i.mapRole = e || null, u = !0;
				}
			}), d.node.setAttribute("data-place-field", "mapRole"), e.append(d.node), c.append(e);
		}
		if (t) {
			let e = /* @__PURE__ */ new Set([t.entityId]), n = t.parentEntityId;
			for (; g.byId.has(n) && !e.has(n);) e.add(n), n = g.byId.get(n).parentEntityId;
			let r = J("div", "qqj-profile-field qqj-place-children-field"), i = Te({
				index: g,
				documentRef: _,
				eligible: (n) => !e.has(n) && g.byId.get(n).parentEntityId !== t.entityId,
				selected: o
			});
			i.node.className += " qqj-window-child-picker";
			let a = Y("secondary-action compact qqj-window-add-children", "添加子地点", () => {
				i.node.hidden = !i.node.hidden, a.setAttribute("aria-expanded", String(!i.node.hidden)), i.node.hidden || i.search.focus?.({ preventScroll: !0 });
			});
			a.setAttribute("data-place-add-children", t.entityId), a.setAttribute("aria-expanded", "false"), i.node.hidden = !0, r.append(a, i.node), c.append(r);
		}
		m("description", "地点描述", "textarea"), m("relations", "方位说明", "textarea");
		let b = !1;
		s.custom({
			title: t ? `编辑地点 · ${t.displayName}` : "新增地点",
			content: c,
			confirmText: "保存",
			cancelText: "取消",
			submit: async () => {
				if (b) throw Error("正在保存地点资料。");
				let a = Object.fromEntries(Object.entries(i).filter(([e, n]) => (t || e !== "mapLevel" || n !== null) && (!t || n !== r[e] || e === "parentEntityId" && n === null && f && l)));
				if (!Object.keys(a).length && !o.size) return !0;
				b = !0;
				try {
					return t ? await e.savePlace(t.entityId, a, n, ...o.size ? [{ childIds: [...o] }] : []) : await e.createPlace(a, n), !0;
				} finally {
					b = !1;
				}
			}
		});
	}
	function Dt(e) {
		if (!G) return null;
		let t = L.get(e);
		for (; t;) {
			if (H?.pinIds.includes(t.entityId)) return t.entityId;
			t = L.get(t.parentEntityId);
		}
		return null;
	}
	function Ot() {
		let e = I.userPosition;
		return ["confirmed", "lastSeen"].includes(e?.status) && L.has(e.placeEntityId) ? Dt(e.placeEntityId) : null;
	}
	let kt = () => `${I.userPosition?.isCurrent ? "当前位置" : "上次位置"} · ${L.get(I.userPosition?.placeEntityId)?.displayName ?? "未知地点"}`;
	function At(e) {
		L.has(e) && (E = e, jt());
	}
	function jt() {
		let e = E ? Dt(E) : null;
		for (let [t, n] of je) n.setAttribute("aria-pressed", String(t === e));
		for (let t of fe?.children ?? []) t.setAttribute("aria-pressed", String([V?.scopeId, e ? null : E].includes(t.getAttribute("data-scope-id"))));
		for (let e of [z, B]) for (let [t, { group: n, summary: r }] of e) {
			let e = String(t === E);
			n.getAttribute("data-selected") !== e && (r.setAttribute("aria-current", e), n.setAttribute("data-selected", e));
		}
	}
	function Mt(e) {
		let t = !W.placeSheets.get(e), n = t ? B : z;
		for (let t of [...bt(e), L.get(e)]) n.has(t.entityId) && R.add(t.entityId);
		t && (Oe = !0, P.open = !0), Rt(), At(e);
	}
	function Nt(e) {
		if (Q(), !L.has(e)) return;
		let t = W.placeSheets.get(e);
		if (!(!t && !B.has(e))) {
			if (t && t !== G && dt(t), R.clear(), Oe = !1, U = "", k.value = "", t && !z.has(e)) {
				let t = /* @__PURE__ */ new Set([e, ...bt(e).map((e) => e.entityId)]);
				Pe = ot(void 0).treeRootIds.some((e) => t.has(e)) ? void 0 : null, Vt(), $();
			}
			Mt(e);
		}
	}
	function Pt(e) {
		Q(), Pe = e, U = "", k.value = "", E = null, R.clear(), Oe = !1, V?.scopeId === ot(e).scopeId ? Rt() : Vt(), $();
	}
	function Ft(e) {
		for (let t = e.target; t && t !== ee; t = t.parentNode) {
			let e = String(t.tagName ?? t.tag ?? "").toLowerCase(), n = String(t.className ?? "").split(/\s+/u);
			if ([
				"button",
				"summary",
				"a",
				"input",
				"textarea",
				"select",
				"label",
				"p",
				"h3",
				"small"
			].includes(e) || n.some((e) => [
				"qqj-inline-select",
				"qqj-profile-menu",
				"qqj-window-tags"
			].includes(e))) return;
		}
		Pt(void 0);
	}
	function It(e) {
		L.get(e) && (Nt(e), (W.placeSheets.get(e) ? z : B).get(e)?.summary?.scrollIntoView?.({ block: "nearest" }));
	}
	function Lt(t, n, r) {
		let i = L.get(t), a = r.get(t).childEntityIds, o = n === B && !!W.placeSheets.get(t), c = n === z && W.placeSheets.get(t) !== G, l = o || c ? [St(t, "进入地图")] : Ct(t), u = a.length || l.length || i.features.length || (i.worldInfoDescriptions ?? []).length || (i.relations ?? []).length, d = J("details", `qqj-window-entry${a.length ? " qqj-window-parent" : " qqj-window-leaf"}${u ? " qqj-window-has-content" : ""}`), f = J("summary", "qqj-window-summary"), p = J("span", "qqj-window-title-icon");
		p.innerHTML = xe(n === B ? a.length ? "Folder" : "FileText" : "place"), f.append(p, J("span", "qqj-window-entry-name", q()?.kind === "sites" && n === z && !r.get(t).parentEntityId ? xt(i) : i.displayName)), !o && s?.custom && e.savePlace && f.append(_t(i)), d.setAttribute("data-place-id", t), f.setAttribute("data-place-id", t), d.open = R.has(t), f.addEventListener("click", () => {
			U.trim() || (d.open ? R.delete(t) : R.add(t)), o || At(t);
		}), d.addEventListener("toggle", () => {
			U.trim() || (d.open ? R.add(t) : R.delete(t));
		});
		let m = J("div", "qqj-window-inline-detail");
		if (o || gt(i, m), l.length) {
			let e = J("div", "qqj-window-place-links");
			e.append(...l), m.append(e);
		}
		if (d.append(f, m), n.set(t, {
			group: d,
			summary: f
		}), a.length) {
			let e = J("div", "qqj-window-children");
			for (let t of a) e.append(Lt(t, n, r));
			d.append(e);
		}
		return d;
	}
	function Rt() {
		let e = U.trim().toLocaleLowerCase().split(/\s+/u).filter(Boolean), t = /* @__PURE__ */ new Set(), n = /* @__PURE__ */ new Set(), r = [];
		if (e.length) for (let i of L.values()) {
			let a = [...bt(i.entityId), i], o = [
				...a.flatMap((e) => [e.displayName, ...e.aliases ?? []]),
				...i.features.map((e) => e.text),
				...(i.worldInfoDescriptions ?? []).map((e) => e.text)
			].join(" ").toLocaleLowerCase();
			if (!e.every((e) => o.includes(e))) continue;
			let s = i.entityId, c = !!W.placeSheets.get(s);
			if ((c ? z : B).has(s)) for (let e of a) (c ? t : n).add(e.entityId);
			else W.placeSheets.get(s) && r.push(St(s, xt(i)));
		}
		for (let [r, i] of [[z, t], [B, n]]) for (let [t, { group: n }] of r) n.hidden = !!e.length && !i.has(t), n.open = e.length ? i.has(t) : R.has(t);
		P.open = e.length ? n.size > 0 : Oe, A.hidden = !r.length, A.replaceChildren(...r), ae.hidden = !U, jt();
	}
	function zt() {
		y(be, "unregister"), z = /* @__PURE__ */ new Map();
		let e = V.treeRootIds.map((e) => {
			let t = Lt(e, z, Je);
			return t.className += " qqj-window-top-level", t;
		});
		be.hidden = !e.length, be.replaceChildren(...e), y(be, "register");
	}
	function Bt() {
		let t = J("div", "qqj-window-breadcrumbs"), n = q()?.rootPlaceId;
		for (let e of bt(n)) t.append(W.placeSheets.get(e.entityId) || B.has(e.entityId) ? St(e.entityId) : J("span", "qqj-window-scope-text", e.displayName));
		for (let e of V.trail) t.append(Y("qqj-window-scope-link", L.get(e).displayName, () => Pt(e)));
		let r = J("div", "qqj-window-navigation-actions");
		V.scopeId && (s?.custom && e.savePlace && r.append(_t(L.get(V.scopeId))), r.append(...Ct(V.scopeId))), y(se, "unregister"), se.replaceChildren(t, r), se.hidden = !t.children.length && !r.children.length, y(se, "register");
	}
	function Vt() {
		W !== tt && (W = tt, L = W.byId ?? new Map((I.places ?? []).map((e) => [e.entityId, e])), Ze = ge(I, W, null)), W.sheets.some((e) => e.id === G) || (G = W.defaultSheetId, Pe = void 0), qe = G ? ge(I, W, G) : Ze;
		let e = Ze.outsideRootIds;
		Je = new Map(qe.places.map((e) => [e.entityId, e])), H = ot(void 0), V = Pe === void 0 ? H : ot(Pe), q()?.rootPlaceId && !V.treeRootIds.length && (V = {
			...V,
			treeRootIds: [q().rootPlaceId]
		}), ft(), ut();
		let t = I.userPosition, n = Ot(), r = JSON.stringify([
			G,
			q()?.assetId ?? F,
			H.groups.map((e) => [
				e.entityId,
				L.get(e.entityId)?.displayName,
				e.siteIds.map((e) => [e, L.get(e)?.displayName])
			]),
			[n, !!(n && t?.isCurrent)]
		]);
		if (r !== Me) {
			Q(!0), X = null, Me = r, je = /* @__PURE__ */ new Map(), y(fe, "unregister"), fe.replaceChildren(), me.replaceChildren();
			let e = oe[q()?.assetId], i = e ? ue(e.id, H.groups) : ke(F, H.groups, L);
			de.innerHTML = `<svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">${i.filter((e) => e.contour).map((e) => `<path class="qqj-window-region-outline" d="${e.contours.map((e) => `M${e.map((e) => e.join(",")).join("L")}Z`).join("")}" fill-rule="evenodd"/>`).join("")}</svg>`;
			for (let e of i) {
				if (e.entityId && e.labelBox) {
					let t = L.get(e.entityId), n = Y("qqj-window-area-open", t.displayName, () => Pt(e.entityId)), r = e.labelBox, i = r.x + r.w / 2, a = r.y + r.h / 2, o = i < 30 ? "start" : i > 70 ? "end" : "center", s = o === "start" ? 100 - i : o === "end" ? i : 2 * Math.min(i, 100 - i);
					n.setAttribute("data-scope-id", e.entityId), n.setAttribute("data-label-align", o), n.setAttribute("title", t.displayName), n.style.left = `${i}%`, n.style.top = `clamp(calc(.7em + 3px),${a}%,calc(100% - .7em - 3px))`, n.style.setProperty("--qqj-window-area-width", `${s}cqw`), fe.append(n);
				}
				for (let { id: r, x: i, y: a } of e.points) {
					let e = Y("qqj-window-marker", "", () => {
						let t = I.userPosition;
						if (W.placeSheets.get(r) !== G) {
							Nt(r);
							return;
						}
						if (Ot() === r) {
							let n = G;
							(X?.marker !== e || !X.open) && Nt(t.placeEntityId), G === n && lt(e);
						} else Nt(r);
					});
					e.setAttribute("aria-label", L.get(r).displayName), e.setAttribute("data-place-id", r), e.setAttribute("data-label-align", i < 30 ? "start" : i > 70 ? "end" : "center"), e.setAttribute("data-label-above", String(a > 70)), e.style.left = `${i}%`, e.style.top = `${a}%`;
					let o = n === r, s = J("span", o ? "qqj-window-current-pin" : "qqj-window-dot");
					if (o) {
						let n = kt();
						e.setAttribute("data-user-position", t.isCurrent ? "current" : "last"), e.setAttribute("aria-expanded", "false"), e.setAttribute("aria-label", `${n}，展开用户头像`), e.style.setProperty("--qqj-window-user-label-width", `${i < 30 ? 100 - i : i > 70 ? i : 2 * Math.min(i, 100 - i)}cqw`), s.innerHTML = xe("place"), s.setAttribute("role", "img"), s.setAttribute("aria-label", n), s.setAttribute("title", n);
					}
					e.append(s, J("span", "qqj-window-marker-label", o ? kt() : L.get(r).displayName)), me.append(e), je.set(r, e);
				}
			}
			j.classList?.toggle?.("empty", !H.pinIds.length), H.pinIds.length || me.append(J("p", "qqj-window-map-empty", I.places.length ? "暂无场地点位，可浏览下方地点资料。" : "尚无已记录地点。"));
		}
		if (n) {
			let e = je.get(n), t = kt();
			e && (e.children[1].textContent = t, e.children[0].setAttribute("aria-label", t), e.children[0].setAttribute("title", t), e.setAttribute("aria-label", `${t}，${e.getAttribute("data-avatar-open") === "true" ? "收起" : "展开"}用户头像`));
		}
		let i = JSON.stringify([t, L.get(t?.placeEntityId)?.displayName]);
		i !== Ne && (Ne = i, N.replaceChildren(), t?.placeEntityId && L.has(t.placeEntityId) && t.status !== "leftUnknown" && N.append(Y("qqj-window-position", kt(), () => It(I.userPosition?.placeEntityId))), t?.status === "leftUnknown" && N.append(J("p", "settings-hint", "已离开，去向未知。")), N.hidden = !N.children.length), zt(), B = /* @__PURE__ */ new Map(), P.hidden = !e.length, Se.textContent = `地图外地点（${W.outside.size}）`;
		let a = new Map(Ze.places.map((e) => [e.entityId, e]));
		y(Ce, "unregister"), Ce.replaceChildren(...e.map((e) => Lt(e, B, a))), Bt(), Rt();
	}
	function $() {
		if (!b) return;
		let n = e.getQianchuangSnapshot();
		pt(n.chatId ?? null);
		let r = re();
		rt !== r && (rt = r, K = null, nt = null, Xe = null, Me = null, D = null), (!K || K.chatId !== n.chatId || K.projectionRevision !== n.projectionRevision || K.places !== n.places || K.mapRootIds !== n.mapRootIds || K.unassignedPlaceIds !== n.unassignedPlaceIds || K.userPosition !== n.userPosition) && (K = n, tt = he(n));
		let i = t?.get?.()?.qianchuangBasemaps?.[T], a = tt, o = a.sheets.find((e) => e.id === G) ?? a.sheets.find((e) => e.id === a.defaultSheetId), s = n.places.find((e) => e.entityId === o?.rootPlaceId), c = s?.mapStyle ? u({
			entityId: s.entityId,
			style: s.mapStyle,
			layout: s.mapLayout,
			previousAssetId: o?.mapAssetId
		}) : d[o?.mapAssetId]?.id, f = p[i] || d[i] ? i : (d[c] ? c : null) ?? (p[n.mapStyle] ? n.mapStyle : l(s?.mapStyle ?? n.mapStyle)[0]?.id ?? "modern"), m = He[f] ?? f, h = F !== m;
		F = m;
		let g = h || D !== n.projectionRevision;
		I = n, g && (D = n.projectionRevision, Vt());
		let _ = De ? "error" : Ee ? "loading" : I.status;
		O.className = `qqj-page-health ${["error", "needsReview"].includes(_) ? "error" : _ === "ready" || _ === "empty" ? "healthy" : "checking"}`;
		let v = De ?? I.error ?? (_ === "disabled" ? "千千结已关闭" : _ === "loading" ? "正在读取地点资料" : _ === "ready" ? !I.syncing && ze || `${I.places.length} 处地点 · 当前范围 ${V?.pinIds.length ?? 0} 处场地` : _ === "empty" ? "尚无地点，可点“初始化”补入世界书地点，或继续对话记录。" : "当前聊天尚无地点资料。");
		O.textContent = v;
	}
	function Ht(t) {
		typeof m == "function" && ne({
			genericAssets: d,
			cityAssets: oe,
			sanitizeSvg: m
		}), Q(!0), X = null, v.deactivate(), b = t, ee = J("section", "qqj-window-page"), O = J("div", "qqj-page-health"), te = J("div", "qqj-window-toolbar"), se = J("div", "qqj-window-navigation");
		let n = J("div", "qqj-history-search");
		k = J("input", "settings-input qqj-history-search-input"), k.type = "search", k.value = U, k.placeholder = "搜索地点、描述或层级", k.setAttribute("aria-label", k.placeholder), ae = Y("secondary-action qqj-history-search-clear", "清除", () => {
			Pt(void 0), k.focus?.({ preventScroll: !0 });
		}), ae.hidden = !U, k.addEventListener("input", () => {
			U = k.value, E = null, R.clear();
			let e = H?.scopeId;
			V?.scopeId === e ? Rt() : (Pe = void 0, Vt(), $());
		}), n.append(k, ae), N = J("div", "qqj-window-user-position");
		let i = J("div", "qqj-window-toolbar-actions");
		if (te.append(N, i), ee.addEventListener("click", Ft), ee.addEventListener("keydown", (e) => {
			e.key === "Escape" && X?.open && (e.preventDefault?.(), e.stopPropagation?.(), Q(!1, !0));
		}), e.organizePlaces && s?.confirm) {
			let t = () => {
				for (let [e, t] of [["initialize", Re], ["organize", Le]]) if (t) {
					let n = e === "initialize" ? "初始化" : "整理";
					t.textContent = Fe && Ie === e ? `取消${n}` : n, t.disabled = !!(Fe && Ie !== e);
				}
			}, n = (n) => async () => {
				if (Fe) {
					Ie === n && Fe.abort();
					return;
				}
				mt(), $();
				let i = T, a = w, o = n === "initialize" ? "初始化" : "整理", c = new AbortController();
				Fe = c, Ie = n, t();
				try {
					let t = n === "initialize" ? "通读当前允许读取的世界书，补入尚未登记的地点与明确层级。有可处理材料时调用摘要模型，保留已有剧情变化、人工修订和删除。可重复使用。" : "根据已有地点及其已保存来源，先核对未归属地点，再校对归属、简介、设施与底图，合并同一地点的别名和重复资料。可补明确缺失上级，清理明确已离场且无后续用途的一次性临时地点。沿同一次摘要模型调用，保留人工修订。";
					if (!await s.confirm({
						title: `${o}地点`,
						body: t,
						confirmText: o,
						cancelText: "取消"
					}) || c.signal.aborted) return;
					let r = await e.organizePlaces({
						mode: n,
						signal: c.signal,
						...n === "organize" ? { unassignedPlaceIdsFor: _e } : {}
					});
					n === "organize" && ["saved", "unchanged"].includes(r?.status) && x && w === a && !c.signal.aborted && e.getQianchuangSnapshot().chatId === i && ht(r), r?.status === "skipped" && await s.info?.({
						title: `${o}地点`,
						body: r.reason === "no-worldbook" ? "当前允许读取的世界书没有可用条目。" : r.reason === "no-places" ? "当前没有可整理的地点。可先初始化或继续对话记录。" : "地点资料已变化，本次结果未保存，请重新操作。"
					});
				} catch (e) {
					e?.name !== "AbortError" && await s.info?.({
						title: `${o}失败`,
						body: r(e, { fallback: `地点${o}失败，原资料已保留。` })
					});
				} finally {
					Fe === c && (Fe = null, Ie = null), t();
				}
			};
			Re = Y("secondary-action compact qqj-window-initialize", "初始化", n("initialize")), Re.setAttribute("data-place-initialize", ""), Re.setAttribute("title", "从允许的世界书补充尚未登记地点，保留现有资料"), Le = Y("secondary-action compact qqj-window-organize", "整理", n("organize")), Le.setAttribute("data-place-organize", ""), Le.setAttribute("title", "整理已有地点及其已保存来源，补齐明确缺失上级"), i.append(Re, Le), t();
		}
		if (s?.custom && e.createPlace) {
			let e = Y("secondary-action compact qqj-window-add", "新增", () => Et());
			e.setAttribute("data-place-create", ""), i.append(e);
		}
		j = J("div", "qqj-window-map"), de = J("div", "qqj-window-regions"), fe = J("div", "qqj-window-areas"), me = J("div", "qqj-window-points"), M = J("small", "qqj-window-copyright"), ye = J("div", "qqj-window-contents"), Me = null, Ne = null, Xe = null, be = J("section", "qqj-window-active-place"), P = J("details", "qqj-window-unassigned"), Se = J("summary", "qqj-window-unassigned-summary"), Ce = J("div", "qqj-window-directory"), Se.addEventListener("click", () => {
			Oe = !P.open;
		}), P.addEventListener("toggle", () => {
			Oe = P.open;
		}), P.append(Se, Ce), ye.append(be, P), ce = J("div", "qqj-window-map-group");
		let a = J("div", "qqj-window-map-viewport");
		a.append(j), ce.append(a, M), A = J("section", "qqj-window-search-results"), A.setAttribute("aria-label", "按路径定位搜索结果"), A.hidden = !0, Ye = J("div", "qqj-window-sheet-row"), ee.append(O, n, A, te, Ye, ce, se, ye), b.replaceChildren(ee), D = null, $();
	}
	async function Ut() {
		if (x) return $(), { status: I.status };
		x = !0, y(ee, "register"), v.activate();
		let t = ++w;
		S = e.subscribe(() => {
			x && $();
		}), C = ie(() => {
			x && (D = null, K = null, nt = null, Xe = null, Me = null, $());
		}), Ee = !0, De = null, $();
		try {
			let r = n?.();
			if (r?.status === "error") throw r.error;
			if (["idle", "preparing"].includes(r?.status) && i) {
				let e = await i();
				if (!x || t !== w) return { status: "stale" };
				if (e?.status !== "ready") return e;
			}
			if (!x || t !== w) return { status: "stale" };
			if (!I.chatId && !n) return { status: "empty" };
			let a = await e.prepareCurrent({ preferCached: !0 });
			return !x || t !== w ? { status: "stale" } : ($(), a);
		} catch (e) {
			return x && t === w && (De = r(e, { fallback: "地点资料暂时无法读取，请重试。" })), { status: "error" };
		} finally {
			x && t === w && (Ee = !1, $());
		}
	}
	function Wt() {
		mt(), Q(!0), Qe && ($e = Number(Qe.scrollLeft) || 0), Qe = null, v.deactivate(), x = !1, w++, S?.(), S = null, C?.(), C = null;
	}
	return Object.freeze({
		mount: Ht,
		activate: Ut,
		deactivate: Wt,
		locate: It
	});
}
//#endregion
export { qe as createQianchuangView };
