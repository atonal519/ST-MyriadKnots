import { a as e, i as t } from "./qianchuang-static~index~qianchuang-view-BjvgQjlB.js";
//#region src/identity.js
var n = new TextEncoder();
function r(e) {
	return typeof e == "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(e);
}
function i() {
	if (typeof globalThis.crypto?.randomUUID == "function") return globalThis.crypto.randomUUID();
	throw Error("宿主缺少 UUID 生成能力");
}
async function a(e) {
	return o(n.encode(String(e)));
}
async function o(e) {
	let t = e instanceof Uint8Array ? e : new Uint8Array(e);
	if (globalThis.crypto?.subtle) {
		let e = await globalThis.crypto.subtle.digest("SHA-256", t), n = new Uint8Array(e);
		return typeof n.toHex == "function" ? n.toHex() : [...n].map((e) => e.toString(16).padStart(2, "0")).join("");
	}
	return globalThis.SillyTavern.libs.sha256(t);
}
//#endregion
//#region src/ui/qianchuang-facility-terms.js
var s = "Bath|卫浴|卫浴,浴室,卫生间,洗手间,盥洗室,独卫|bath\nWashingMachine|洗衣/洗烘|洗烘一体机,洗烘,洗衣机,洗衣房,洗衣区,洗衣间,烘干机,干衣机|laundry\nCookingPot|厨房|厨房,岛台,中岛台,炉灶,灶台,电磁炉,燃气灶,炊具,烹饪区|kitchen\nUtensils|用餐|餐厅,餐桌,用餐区,就餐区,饭厅|dining\nBedDouble|床铺/休息|双人床,大床,床铺,床榻,卧榻,铺位,休息区,床|rest\nArchive|收纳|衣柜,收纳柜,储物柜,储物间,收纳架,储藏室,置物架,衣帽间,橱柜,衣橱,床头柜,储藏柜|storage\nBriefcaseBusiness|工作区|书桌,办公桌,工作台,操作台,办公区,工作区,调音台,录音台|work\nSportShoe|鞋柜|鞋柜,鞋櫃,鞋履柜\nSportShoe|鞋架|鞋架\nMirrorRectangular|镜子|镜子,镜面,镜墙,全身镜,穿衣镜,梳妆镜,落地镜,化妆镜,鏡子\nMirrorRound|圆镜|圆镜,圆形镜\nSofa|沙发|沙发床,组合沙发,沙发,沙發\nArmchair|座椅|按摩椅,躺椅,座椅,椅子,软凳,换鞋凳,板凳,长凳,凳子,椅,凳\nRockingChair|摇椅|摇椅\nRectangleHorizontal|地毯|地毯\nRectangleHorizontal|地垫|地垫,门垫\nTable|茶几|茶几,边几,咖啡桌\nTable2|桌子|玻璃桌,圆桌,长桌,桌子\nBedSingle|单人床|单人床,上下铺,高低床,折叠床\nBlinds|窗帘|窗帘,百叶窗,遮光帘,纱帘\nAppWindow|窗户|落地窗,飘窗,天窗,窗户,采光窗\nDoorOpen|门厅|玄关,门厅,门廊\nDoorClosed|房门|房门,隔音门,推拉门,防盗门\nRefrigerator|冰箱|冰箱,冷柜,冰柜,冷藏柜\nMicrowave|微波炉|微波炉\nMicrowave|烤箱|烤箱,烤炉\nCoffee|咖啡|咖啡机,咖啡壶,咖啡吧,咖啡器具\nCupSoda|饮品|饮水机,饮水台,净水器,茶水间,茶具,水杯,杯子\nFlame|热水|热水器,热水系统\nAirVent|空调/通风|中央空调,空调,新风系统,通风系统,排风机,通风口,新风机\nFan|风扇|电风扇,风扇,吊扇\nHeater|供暖|暖气,地暖,取暖器,暖风机,壁炉,供暖\nWind|空气净化|空气净化器,净化器,加湿器,除湿机\nShowerHead|淋浴|淋浴间,淋浴房,淋浴,花洒,莲蓬头\nBath|浴缸|浴缸,浴桶\nToilet|马桶|马桶,坐便器,蹲便器\nDroplets|洗漱|洗手台,盥洗台,洗漱台,台盆,面盆\nSoapDispenserDroplet|洗护|洗手液,皂液器,洗护用品\nSprayCan|消毒|消毒喷雾机,消毒机,消毒喷雾,除菌机\nTrash2|垃圾收集|垃圾桶,垃圾箱,垃圾收集点,回收箱\nLightbulb|照明|感应式照明,照明,灯带,顶灯,吸顶灯,感应灯,夜灯\nLampDesk|台灯|台灯,书灯,阅读灯\nLampFloor|落地灯|落地灯\nLampCeiling|吊灯|吊灯\nLampWallUp|壁灯|壁灯\nSpotlight|射灯|射灯,聚光灯,舞台灯\nFlashlight|手电|手电筒,应急手电\nTv|电视|壁挂电视,电视机,电视\nProjector|投影|投影仪,投影机,投影幕,投影屏,全息投影\nMonitor|显示器|显示器,电脑屏幕,监视器,显示屏\nMonitorSpeaker|影音设备|影音设备,家庭影院,音视频系统\nSpeaker|音响|音响,扬声器,扩音器,喇叭\nHeadphones|耳机|耳机,监听耳机\nMic|录音|麦克风,话筒,录音设备,录音间,录音棚,录音室\nAudioLines|调音|调音设备,混音器,混音台,音频接口\nMusic|音乐设备|音乐设备,乐器,练歌室,音乐室\nPiano|钢琴|钢琴,电子琴,键盘琴\nGuitar|吉他|吉他,贝斯\nDrum|架子鼓|架子鼓,鼓组\nRadio|广播|广播系统,收音机,对讲广播\nTurntable|唱片机|唱片机,留声机,黑胶机\nGamepad2|游戏设备|游戏机,游戏主机,游戏设备,街机,游戏手柄\nDices|桌游|桌游,骰子,棋牌桌,麻将桌\nChessKing|棋具|棋盘,象棋,国际象棋,围棋\nDumbbell|健身|哑铃,杠铃,健身器材,健身器械,力量训练器\nActivity|跑步机|跑步机,跑步带\nBike|单车|动感单车,健身单车,自行车,单车\nVolleyball|球类|篮球,排球,足球,球场,球类用品\nTarget|靶场|射击靶,靶场,射箭场,飞镖靶\nWaves|泳池|游泳池,泳池,戏水池,温泉池\nAccessibility|无障碍|无障碍通道,无障碍设施,轮椅坡道\nLaptop|电脑|笔记本电脑,笔记本,电脑,计算机\nTablet|平板|平板电脑,平板终端\nSmartphone|手机|智能手机,手机,通讯终端\nKeyboard|键盘|键盘\nMouse|鼠标|鼠标\nPrinter|打印/复印|打印机,复印机,一体打印机\nScanLine|扫描|扫描仪,扫描设备\nRouter|路由器|路由器\nWifi|网络|无线路由器,无线网络,无线网,宽带,网络接口,网线接口\nCable|布线|线缆,电缆,数据线,布线\nPlug|插座|插座,插线板,接线板,电源接口\nBatteryCharging|充电|充电桩,充电器,充电站,充电接口\nServer|服务器|服务器,机柜,服务器机房,数据中心\nDatabase|资料库|数据库,资料库\nBookOpen|书籍|书籍,图书,藏书,书本\nLibraryBig|书架|书架,图书架,阅览区,阅览室\nNotebookPen|文具|文具,笔记本册,便签,书写用品\nFileText|文件|资料柜,文件柜,档案柜,文件架\nPresentation|会议|会议桌,会议设备,会议室,演示屏\nClipboard|白板|白板,公告板,留言板\nCalculator|计算器|计算器,计算设备\nPhone|电话|座机,电话机,内线电话\nAlarmClock|闹钟|闹钟\nClock|时钟|时钟,挂钟,壁钟\nThermometer|温度监测|温度计,温控器,温湿度计\nShieldCheck|安保|双重安保关卡,安保关卡,安保,安检,安防,警卫岗\nDoorClosedLocked|门禁|门禁,门卡系统,刷卡器,气闸\nLockKeyhole|门锁|电子锁,密码锁,智能锁,门锁\nFingerprint|指纹识别|指纹锁,指纹识别,指纹门禁\nCctv|监控|监控摄像头,摄像监控,监控系统,监控探头,监控\nCamera|摄影|摄像机,照相机,相机,摄影设备,摄影棚\nVideo|视频设备|视频设备,摄录设备,摄影机\nBellRing|报警|报警器,报警装置,警报器,警铃\nFireExtinguisher|消防|灭火器,消防栓,消防设备,消防箱\nSiren|应急警报|警报系统,应急警报,报警灯\nKeyRound|钥匙|钥匙,门卡,钥匙柜\nVault|保险柜|保险柜,保险箱,保管柜\nBriefcaseMedical|医疗|医疗用品,医疗箱,医疗设备,医务室\nBriefcaseMedical|急救|急救箱,急救包,急救用品,应急医疗包\nPillBottle|药品|药品,药箱,药柜,常备药\nStethoscope|诊疗|听诊器,诊疗设备,诊疗床\nBandage|护理|绷带,创可贴,护理用品\nSyringe|注射用品|注射器,注射用品\nHeartPulse|生命监测|心电监护仪,生命监测仪,心率监测\nMicroscope|显微镜|显微镜\nTestTubes|实验设备|试管,实验设备,实验台\nFlaskConical|实验器皿|烧杯,烧瓶,实验器皿\nArrowUpDown|电梯|私人电梯,电梯,升降梯,升降机\nMoveUpRight|楼梯|楼梯,扶梯,步梯\nSquareParking|停车|停车位,停车场,停车库,车库,泊车区\nCar|汽车|汽车,轿车,车辆,商务车\nCarTaxiFront|出租车|出租车,的士\nBus|公交|公交车,巴士,接驳车\nTrainFront|轨道交通|地铁,列车,火车,轨道站台\nTramFront|有轨电车|有轨电车,轻轨\nPlane|机场设施|停机坪,飞机,机场,航站楼\nShip|船舶码头|船舶,游艇,码头,泊位\nMotorbike|摩托|摩托车,电动车\nFuel|燃油|加油站,加油机,油罐\nWarehouse|仓储|仓库,仓储,货架,堆场\nPackage|包裹存放|快递暂存区,快递柜,包裹柜,包裹存放,快递区\nShoppingCart|购物|购物车,购物推车\nStore|商店设施|售货机,自动售卖机,售货柜,商店\nCookingPot|锅具|锅具,炒锅,汤锅\nUtensilsCrossed|餐具|餐具,刀叉,碗碟\nWine|酒吧|文艺酒吧,酒吧,酒柜,酒架\nMartini|吧台|吧台,调酒台\nRefrigerator|冷藏|冷藏设备,冷藏间,冷库\nIceCreamBowl|冷饮|冰淇淋机,制冰机,冷饮机\nWrench|工具|工具箱,维修工具,扳手\nHammer|施工工具|锤子,钳工台,施工工具\nDrill|钻具|电钻,钻机\nScissors|剪裁|剪刀,裁剪工具,裁剪台\nPaintbrush|美术用品|画笔,画具,美术用品\nPaintRoller|涂装|涂装设备,滚筒刷\nRuler|测量|尺子,卷尺,测量工具\nScale|称重|电子秤,体重秤,称重台\nCog|机械设备|机械设备,机械装置\nGauge|仪表|仪表盘,控制仪表,压力表\nPower|供电|供电系统,发电机,电力装置\nBolt|配电|配电箱,电闸,电控箱\nSolarPanel|太阳能|太阳能板,光伏板\nAtom|反应堆|反应堆,反应炉\nSatelliteDish|天线|卫星天线,通讯天线,雷达天线\nRadar|雷达|雷达,探测器\nTelescope|观测|望远镜,观测设备\nMapPinned|导航|导航仪,定位仪,导航设备\nSprout|绿植|绿植,盆栽,室内植物\nFlower2|花卉|花瓶,花卉,花坛\nTrees|树木|树木,林木,庭院树\nFence|围栏|围栏,栅栏,栏杆\nTent|露营|帐篷,露营设施,营地装备\nUmbrella|遮阳|遮阳伞,阳伞\nFlameKindling|篝火|火盆,篝火,营火\nBird|鸟舍|鸟笼,鸟舍\nPawPrint|宠物用品|宠物用品,猫爬架,宠物窝,宠物区\nFish|鱼缸|鱼缸,水族箱\nTrash|清洁用品|清洁用品,扫除用具\nBrushCleaning|清洁设备|扫地机器人,清扫机器人,清洁设备\nHand|手套|工作手套,防护手套\nHardHat|防护|安全帽,防护用品\nLuggage|行李|行李箱,行李架,行李寄存\nShirt|衣物|衣物,外套,衣架,更衣用品\nWatch|穿戴设备|手表,智能手表,穿戴设备\nShoppingBag|储物袋|购物袋,储物袋,手提袋\nBedDouble|床榻|罗汉榻,贵妃榻,短榻,矮榻,竹榻,软榻,木榻,架子床,拔步床,月洞床\nShelvingUnit|陈列架|博古架,多宝格\nColumns3|屏风|屏风,座屏,插屏,围屏\nTable2|桌案|茶案,书案,画案,供案,香案,条案,八仙桌,四仙桌\nArmchair|座椅|太师椅,圈椅,官帽椅,交椅,玫瑰椅\nFlame|香炉|香炉,熏炉,薰炉\nFlame|灯火|油灯,烛台,烛灯,灯笼,宫灯,纱灯,走马灯\nFlameKindling|炉火|火炉,炭盆,炭炉,泥炉,手炉,脚炉,熏笼\nShelvingUnit|药柜|百子柜,药橱,中药柜,药屉\nCoffee|茶具|茶盏,茶碗,茶壶,茶盘,盖碗,紫砂壶,公道杯\nAmphora|陶瓮|陶瓮,水瓮,米瓮,酒瓮,酒坛,陶罐,瓷罐\nArchive|箱笼|箱笼,木箱,妆奁,衣箱".split("\n").map((e) => {
	let [t, n, r, i] = e.split("|");
	return {
		icon: t,
		label: n,
		terms: r.split(","),
		key: i || t
	};
}), c = Object.freeze([
	{
		id: "modern",
		label: "现代城市",
		tags: ["现代", "架空城市"],
		layouts: [
			"inland",
			"river",
			"coast"
		],
		layoutLabels: {
			inland: "内陆街网、环向城区",
			river: "河道穿城",
			coast: "城市水岸、滨海街区"
		}
	},
	{
		id: "modern-town",
		label: "现代小城",
		tags: [
			"现代",
			"小城",
			"低密街区"
		],
		layouts: [
			"plain",
			"river",
			"hills",
			"coast"
		],
		layoutLabels: {
			plain: "内陆小城、公共中心",
			river: "临水小城、规整街区",
			hills: "山麓小城",
			coast: "滨湾小城、斜向街区"
		}
	},
	{
		id: "old-town",
		label: "古风城镇",
		tags: [
			"西幻",
			"江湖",
			"古风",
			"架空城镇"
		],
		layouts: [
			"inland",
			"river",
			"mountain",
			"coast"
		],
		layoutLabels: {
			inland: "内陆城镇、平原田镇",
			river: "河谷聚落、桥与田野",
			mountain: "山地城镇",
			coast: "河口港镇、码头街巷"
		}
	},
	{
		id: "terrain",
		label: "自然地形（西幻、江湖、现代郊野或类地星球）",
		tags: [
			"西幻",
			"江湖",
			"郊野",
			"地表",
			"类地星球"
		],
		layouts: [
			"mountain",
			"forest",
			"forest-river",
			"coast",
			"snow",
			"grassland",
			"desert"
		],
		layoutLabels: {
			mountain: "山谷河流、等高线",
			forest: "森林山地",
			"forest-river": "林地河谷",
			coast: "海岸原野、湾岸",
			snow: "北地湖群、山地",
			grassland: "平原郊野",
			desert: "荒漠沟壑"
		}
	},
	{
		id: "palace",
		label: "宫苑",
		tags: ["宫廷", "宫苑"],
		layouts: [
			"axial",
			"courtyard",
			"honmaru"
		],
		layoutLabels: {
			axial: "中轴宫苑",
			courtyard: "院落宫苑、园林庄园",
			honmaru: "本丸、和风御殿、日式生活院落群；刀剑乱舞/刀剣乱舞/Touken Ranbu仅作题材参考，按本范围实际环境选择"
		}
	},
	{
		id: "campus",
		label: "校园（按实际空间布局）",
		tags: [
			"校园",
			"学校",
			"高中",
			"学院",
			"大学"
		],
		layouts: [
			"compact",
			"garden",
			"university"
		],
		layoutLabels: {
			compact: "教学楼与运动场相邻的紧凑校园，高中或小学院",
			garden: "楼群、庭园与生活区组成的园林校园，高中或小大学；私立不等于园林或豪华",
			university: "多院系、宿舍与校内路网组成的综合大学校区；普通学校不默认此项"
		}
	},
	{
		id: "sci-fi",
		label: "科幻设施、星舰或基地内部",
		tags: [
			"科幻",
			"舰内",
			"设施内部"
		],
		layouts: ["linear", "ring"],
		layoutLabels: {
			linear: "甲板通道、生活舱",
			ring: "环状设施、联通舱区"
		}
	},
	{
		id: "alien",
		label: "特殊异星地表",
		tags: [
			"科幻",
			"异星",
			"地表"
		],
		layouts: ["rocky", "organic"],
		layoutLabels: {
			rocky: "岩质山地、荒漠",
			organic: "生态地表、森林海岸"
		}
	}
]), l = (e) => e === "town" || c.some((t) => t.id === e);
function u(e) {
	return l(e) ? e : typeof e == "string" && [
		"campus",
		"校园",
		"校区",
		"学校",
		"school"
	].includes(e.trim().toLowerCase()) ? "campus" : void 0;
}
var d = (e, t = null) => c.some((n) => (!t || n.id === (t === "town" ? "old-town" : t)) && n.layouts.includes(e));
function f(e, t = null) {
	if (d(e, t)) return e;
	if (typeof e != "string") return;
	let n = e.trim();
	return (n.toLowerCase() === "honmaru" || [
		"本丸",
		"和风院落",
		"和风御殿",
		"日式院落群"
	].includes(n)) && d("honmaru", t) ? "honmaru" : Object.entries({
		compact: [
			"compact",
			"紧凑校园",
			"紧凑校区"
		],
		garden: [
			"garden",
			"园林校园",
			"园林校区",
			"园区型校区"
		],
		university: [
			"university",
			"综合大学",
			"综合大学校园"
		]
	}).find(([e, r]) => d(e, t) && r.includes(n.toLowerCase()))?.[0];
}
var p = new Set(e);
function m(e) {
	if (!Array.isArray(e)) return;
	let n = /* @__PURE__ */ new Map();
	for (let r of e) {
		if (!r || typeof r.label != "string" || !r.label.trim()) continue;
		let e = r.label.trim(), i = t(r.icon), a = p.has(i) ? i : "MapPin";
		n.set(JSON.stringify([a, e]), {
			icon: a,
			label: e
		});
	}
	return [...n.values()];
}
var h = () => ({
	names: e,
	keywords: s.map(({ icon: e, label: t, terms: n }) => ({
		icon: e,
		label: t,
		terms: n
	}))
}), g = /[\u3400-\u9fff]/u, _ = Object.freeze({
	QQJ_TIME_CALENDAR_CHANGED: "历法已变化，未采用旧月表的推演结果。请按当前历法重新补查。",
	QQJ_DISABLED: "千千结当前已关闭。",
	QQJ_CONFIG: "API 配置不完整，请检查 URL、Key 和模型。",
	QQJ_PRESET_INVALID: "所选 API 预设已失效。",
	QQJ_TIMEOUT: "API 请求超时，请检查网络或调高超时时间。",
	QQJ_AUTH: "API 认证失败，请检查 Key 和模型权限。",
	QQJ_NOT_FOUND: "API 404，请检查地址和模型名。",
	QQJ_RATE_LIMIT: "API 请求过于频繁，请稍后再试。",
	QQJ_SERVER: "API 服务暂时异常，请稍后再试。",
	QQJ_UPSTREAM: "API 请求失败，上游返回了错误。",
	QQJ_NETWORK: "无法连接 API，请检查地址和网络。",
	QQJ_REQUEST_FORMAT: "API 请求参数或响应格式与当前网关不兼容。",
	QQJ_HTTP_RESPONSE_JSON: "API 响应不是合法 JSON。",
	QQJ_STREAM_EVENT_JSON: "流式响应事件不是合法 JSON。",
	QQJ_COMPLETION_JSON: "模型输出中没有完整的 JSON 结果。",
	QQJ_OUTPUT_TRUNCATED: "模型输出疑似被截断。",
	QQJ_TRANSPORT_BUDGET: "本次任务的网络尝试次数已用完，请稍后重试。",
	BACKEND_TIMEOUT: "记忆存储请求超时，请稍后重试。",
	BACKEND_NETWORK: "记忆存储连接失败，请稍后重试。",
	QQJ_EMPTY: "模型没有返回可用结果，请重试。",
	V3_RECALL_MEMORY_PREPARATION_TIMEOUT: "当前聊天记忆准备超时。",
	V3_RECALL_SOURCE_UNAVAILABLE: "当前聊天记忆暂时无法读取。",
	V3_MEMORY_FOUNDATION_NOT_READY: "后端数据尚未就绪，请稍后重试。",
	V3_MEMORY_LOAD_FAILED: "记忆数据读取失败，请稍后重试。",
	V3_MEMORY_PERSIST_FAILED: "记忆保存失败，请稍后重试。",
	V3_MEMORY_PREFIX_CHANGED: "资料依据已变化，本次操作未完成，请刷新状态后重试。",
	V3_MEMORY_COMMIT_FAILED: "记忆保存失败，请稍后重试。",
	V3_MEMORY_SUMMARY_TOO_LONG: "摘要超过 4000 字，请缩短后保存。",
	V3_MEMORY_EXACT_ANCHORS_LIMIT: "每楼关键原文最多保存 60 条，请删除多余条目后再保存。",
	V3_MEMORY_EXACT_ANCHOR_INVALID: "关键原文需要填写载体名称和完整内容；请检查后再保存。",
	V3_MEMORY_EXACT_ANCHOR_STALE: "关键原文条目已变化，请刷新后重新编辑。",
	V3_MEMORY_EXACT_ANCHOR_CARRIER_LIMIT: "载体名称超过 500 字，请缩短后保存。",
	V3_MEMORY_EXACT_ANCHOR_TEXT_LIMIT: "关键原文内容超过 2000 字，请缩短后保存。",
	V3_MEMORY_EXACT_ANCHOR_KNOWLEDGE_INVALID: "原文所选知情人物已不存在或已变化，请刷新后重新选择。",
	V3_MEMORY_EXACT_ANCHOR_KNOWLEDGE_LIMIT: "每条关键原文最多选择 80 位知情人物。",
	V3_MEMORY_REVISION_NOTE_TOO_LONG: "修订说明超过 1000 字，请缩短后保存。",
	V3_RECALL_FAILED: "记忆召回失败，请稍后重试。",
	V3_CSE_FAILED: "人物状态分析失败，请稍后重试。",
	V3_EXTRACTOR_SUMMARY_INVALID: "模型没有返回可用摘要，请重新提取本楼。",
	V3_EXTRACTOR_MULTIPLE_RESULTS: "模型返回了多份不同摘要，无法确认；请重新提取本楼。",
	V3_EXTRACTOR_LOCAL_SCOPE_INVALID: "当前楼与提取目标不一致，请刷新后重新提取本楼。",
	V3_EXTRACTOR_LOCAL_CATALOG_INVALID: "人物资料与当前记忆不一致，请刷新后重新提取本楼。",
	V3_EXTRACTOR_ENTITY_KEY_INVALID: "返回的人物身份无法确认，请重新提取本楼。",
	V3_EXTRACTOR_ENTITY_TYPE_CONFLICT: "返回的人物类型与现有身份不一致，请重新提取本楼。",
	V3_EXTRACTOR_ENTITY_AMBIGUOUS: "人物称谓对应多人，无法确认；请重新提取本楼。",
	V3_EXTRACTOR_USER_ROLE_CONFLICT: "返回的人物身份与用户身份冲突，请检查称谓后重试。"
}), v = (e) => String(e ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 500);
function y(e, { fallback: t = "" } = {}) {
	if (e == null || e === "") return v(t);
	let n = v(typeof e == "string" ? e : e?.message), r = v(typeof e == "object" ? e?.code : "");
	if (r === "QQJ_HOST_TIMEOUT") return `${{
		identityBeforeSave: "读取聊天存档",
		chatList: "读取聊天列表",
		identitySave: "保存聊天身份",
		identityVerify: "读回聊天身份",
		metadataSave: "保存聊天归属"
	}[e.hostStep] || "准备聊天身份"}超时。请在记忆管理中点击“刷新状态”，重新核对当前存档。`;
	if (r === "V3_COMMIT_INDEX_TIMEOUT") return n || "核对楼层索引超时，请稍后重试。";
	if (r.startsWith("V3_MEMORY_EXACT_ANCHOR_") && _[r] && g.test(n)) return n;
	if (r === "BACKEND_NETWORK" || /^(?:读取|保存|删除)记忆失败，无法连接记忆存储(?:服务)?/u.test(n)) return _.BACKEND_NETWORK;
	if (r === "BACKEND_TIMEOUT" || /^(?:读取|保存|删除)记忆超时/u.test(n)) return _.BACKEND_TIMEOUT;
	if (r === "BACKEND_HTTP") {
		let t = Number(e?.httpStatus ?? e?.status);
		return t === 409 ? "记忆记录已更新，请刷新后重试。" : Number.isSafeInteger(t) && t >= 400 && t <= 599 ? `记忆存储请求失败（HTTP ${t}）。` : "记忆存储请求失败，请稍后重试。";
	}
	if (_[r]) return _[r];
	let i = v(typeof e == "object" ? e?.name : "");
	if (i === "AbortError" || /(?:operation was aborted|request (?:was )?aborted|aborterror)/iu.test(n)) return "操作已取消。";
	if (i === "TimeoutError" || /(?:timed?\s*out|timeout)/iu.test(n)) return "请求超时，请稍后重试。";
	let a = Number(typeof e == "object" ? e?.httpStatus ?? e?.status : 0);
	return a === 401 ? "认证失败，请检查账号凭据或 API Key。" : a === 403 ? "当前账号没有执行此操作的权限。" : a === 404 ? "请求的资源不存在，请检查配置。" : a === 408 || a === 504 ? "请求超时，请稍后重试。" : a === 409 ? "数据发生冲突，请刷新后重试。" : a === 429 ? "请求过于频繁，请稍后再试。" : a >= 500 ? "服务暂时异常，请稍后再试。" : /^(?:load failed|failed to fetch)$/iu.test(n) || /(?:networkerror|network request failed|fetch failed|internet disconnected|connection (?:refused|reset))/iu.test(n) ? "网络连接失败，请检查网络或 API 地址。" : /(?:unauthori[sz]ed|authentication failed|invalid api key|incorrect api key|forbidden|permission denied|access denied)/iu.test(n) ? "认证或权限检查失败，请检查账号凭据和 API Key。" : /(?:rate.?limit|too many requests)/iu.test(n) ? "请求过于频繁，请稍后再试。" : i === "SyntaxError" && /json/iu.test(n) || /(?:unexpected end of json input|unexpected token.+(?:in json at position|is not valid json)|json(?:\.|\s+)parse(?:\s+error)?)/iu.test(n) ? "返回数据不是合法 JSON，请稍后重试。" : n && g.test(n) ? n : v(t);
}
function b(e, t) {
	if (!e || !t) return !1;
	if (e === t) return !0;
	let n = typeof e == "string" ? { message: e } : e, r = typeof t == "string" ? { message: t } : t;
	return !n.message || n.message !== r.message || n.code && r.code && n.code !== r.code ? !1 : n.runId && n.runId === r.runId && n.floorId && n.floorId === r.floorId ? !n.lastFailedAt || !r.lastFailedAt || n.lastFailedAt === r.lastFailedAt : [
		"runId",
		"floorId",
		"lastFailedAt"
	].every((e) => n[e] === r[e]);
}
//#endregion
//#region src/ui/inline-select.js
var x = (e) => (Array.isArray(e) ? e : []).map((e) => ({
	value: String(e?.value ?? ""),
	label: String(e?.label ?? e?.value ?? "")
}));
function S({ documentRef: e = globalThis.document, options: t = [], value: n = "", ariaLabel: r = "选择", onChange: i = null, onSelect: a = null, onFocus: o = null, searchable: s = !1, searchPlaceholder: c = "搜索选项", showChevron: l = !0 } = {}) {
	if (!e?.createElement) throw TypeError("inline select documentRef 无效");
	let u = x(t), d = e.createElement("div");
	d.className = `qqj-inline-select${s ? " qqj-inline-select-searchable" : ""}`;
	let f = e.createElement("button");
	f.type = "button", f.className = "settings-input qqj-inline-select-trigger", f.setAttribute("aria-label", r), f.setAttribute("aria-haspopup", "listbox"), f.setAttribute("aria-expanded", "false");
	let p = e.createElement("span");
	p.className = "qqj-inline-select-value";
	let m = e.createElement("span");
	m.className = "qqj-inline-select-chevron", m.textContent = "›", m.setAttribute("aria-hidden", "true");
	let h = e.createElement("div");
	h.className = "qqj-inline-select-options", h.setAttribute("role", "listbox"), h.hidden = !0;
	let g = s ? e.createElement("div") : null, _ = s ? e.createElement("input") : null, v = s ? e.createElement("button") : null, y = s ? e.createElement("p") : null;
	if (s) {
		g.className = "qqj-inline-select-search-panel", g.hidden = !0;
		let t = e.createElement("div");
		t.className = "qqj-inline-select-search-row", _.className = "settings-input qqj-inline-select-search-input", _.type = "search", _.value = "", _.placeholder = c, _.setAttribute("aria-label", c), v.className = "secondary-action compact qqj-inline-select-search-clear", v.type = "button", v.textContent = "清空", v.setAttribute("aria-label", "清空搜索"), v.setAttribute("title", "清空搜索"), y.className = "settings-hint qqj-inline-select-empty", y.textContent = "没有匹配的选项。", y.setAttribute("role", "status"), y.hidden = !0, _.addEventListener("input", O), v.addEventListener("click", (e) => {
			e?.preventDefault?.(), e?.stopPropagation?.(), _.value = "", O(), _.focus?.({ preventScroll: !0 });
		}), _.addEventListener("keydown", (e) => {
			if (e.isComposing || e.keyCode === 229 || ![
				"Escape",
				"Enter",
				"ArrowDown",
				"ArrowUp"
			].includes(e.key)) return;
			if (e.preventDefault?.(), e.stopPropagation?.(), e.key === "Escape") {
				A(), f.focus?.({ preventScroll: !0 });
				return;
			}
			let t = E();
			if (e.key === "Enter") {
				let e = T[u.findIndex((e) => e.value === b)], n = t.includes(e) ? e : t[0];
				n && M(u[T.indexOf(n)].value, !0);
				return;
			}
			D(e.key === "ArrowUp" ? t.at(-1) : t[0]);
		}), t.append(_, v), g.append(t, h, y);
	}
	let b = String(n ?? ""), S = !1, C = !1, w = !1, T = u.map((t) => {
		let n = e.createElement("button");
		n.type = "button", n.className = "qqj-inline-select-option", n.textContent = t.label, n.setAttribute("role", "option"), n.setAttribute("tabindex", "-1"), n.setAttribute("data-value", t.value);
		let r = !1;
		return n.addEventListener("click", (e) => {
			if (e?.stopPropagation?.(), r) {
				r = !1;
				return;
			}
			S || M(t.value, !0);
		}), n.addEventListener("keydown", (e) => {
			if (e.key === "Escape") {
				e.preventDefault?.(), e.stopPropagation?.(), A(), f.focus?.({ preventScroll: !0 });
				return;
			}
			if (e.key === "Enter" || e.key === " ") {
				e.preventDefault?.(), e.stopPropagation?.(), r = !0, globalThis.setTimeout?.(() => {
					r = !1;
				}, 0), M(t.value, !0);
				return;
			}
			if (![
				"ArrowDown",
				"ArrowUp",
				...s ? ["Home", "End"] : []
			].includes(e.key)) return;
			e.preventDefault?.(), e.stopPropagation?.();
			let i = s ? E() : T, a = i.indexOf(n), o = e.key === "ArrowDown" ? 1 : -1, c = e.key === "Home" ? i[0] : e.key === "End" ? i.at(-1) : i[(a + o + i.length) % i.length];
			s ? D(c) : c?.focus?.({ preventScroll: !0 });
		}), h.append(n), n;
	}), E = () => T.filter((e) => !e.hidden && !e.disabled), D = (e) => {
		e?.focus?.({ preventScroll: !0 }), e?.scrollIntoView?.({ block: "nearest" });
	};
	function O() {
		if (!s) return;
		let e = _.value.trim().toLocaleLowerCase().split(/\s+/u).filter(Boolean);
		for (let t = 0; t < T.length; t += 1) T[t].hidden = !e.every((e) => u[t].label.toLocaleLowerCase().includes(e));
		let t = T.some((e) => !e.hidden);
		y.hidden = t, h.hidden = !C || !t, v.disabled = S || !_.value;
	}
	function k() {
		let e = u.find((e) => e.value === b) ?? u[0] ?? {
			value: "",
			label: "无可选项"
		};
		u.some((e) => e.value === b) || (b = e.value), p.textContent = e.label;
		for (let e = 0; e < T.length; e += 1) {
			let t = u[e].value === b;
			T[e].className = `qqj-inline-select-option${t ? " active" : ""}`, T[e].setAttribute("aria-selected", String(t)), T[e].disabled = S;
		}
		f.disabled = S, s && (_.disabled = S, O());
	}
	function A() {
		C = !1, h.hidden = !0, g && (g.hidden = !0), d.classList?.remove?.("open"), f.setAttribute("aria-expanded", "false");
	}
	function j() {
		if (!S) {
			if (C = !0, h.hidden = !1, d.classList?.add?.("open"), f.setAttribute("aria-expanded", "true"), s) {
				g.hidden = !1, _.value = "", O(), _.focus?.({ preventScroll: !0 });
				return;
			}
			(T[u.findIndex((e) => e.value === b)] ?? T[0])?.focus?.({ preventScroll: !0 });
		}
	}
	function M(e, t = !1) {
		let n = String(e ?? "");
		if (!u.some((e) => e.value === n)) return !1;
		let r = n !== b;
		if (b = n, k(), A(), t && r && i?.(b), t && a?.(b), t) try {
			f.focus?.({ preventScroll: !0 });
		} catch {
			f.focus?.();
		}
		return !0;
	}
	function N(e, t) {
		let n = u.findIndex((t) => t.value === String(e ?? ""));
		return n < 0 ? !1 : (u[n].label = String(t ?? ""), T[n].textContent = u[n].label, k(), !0);
	}
	return f.addEventListener("focus", () => o?.()), f.addEventListener("click", (e) => {
		if (e?.stopPropagation?.(), w) {
			w = !1;
			return;
		}
		C ? A() : j();
	}), f.addEventListener("keydown", (e) => {
		if (e.key === "Escape") {
			e.preventDefault?.(), e.stopPropagation?.(), A();
			return;
		}
		[
			"Enter",
			" ",
			"ArrowDown",
			"ArrowUp"
		].includes(e.key) && (e.preventDefault?.(), e.stopPropagation?.(), (e.key === "Enter" || e.key === " ") && (w = !0, globalThis.setTimeout?.(() => {
			w = !1;
		}, 0)), j());
	}), d.addEventListener("focusout", (e) => {
		if (e.relatedTarget && d.contains(e.relatedTarget)) return;
		let t = d.getRootNode();
		setTimeout(() => {
			d.contains(t.activeElement) || A();
		}, 0);
	}), d.append(f, g ?? h), f.append(p), l && f.append(m), Object.defineProperty(d, "value", {
		configurable: !0,
		get: () => b,
		set: (e) => {
			M(e, !1);
		}
	}), Object.defineProperty(d, "disabled", {
		configurable: !0,
		get: () => S,
		set: (e) => {
			S = e === !0, S && A(), k();
		}
	}), k(), Object.freeze({
		node: d,
		trigger: f,
		list: h,
		get value() {
			return b;
		},
		setValue: (e) => M(e, !1),
		setOptionLabel: N,
		setDisabled: (e) => {
			d.disabled = e;
		},
		open: j,
		close: A
	});
}
//#endregion
//#region src/ui/operation-menu-controller.js
function C(e, t) {
	let n = t.visualViewport, r = n?.offsetLeft ?? 0, i = n?.offsetTop ?? 0, a = i + (n?.height ?? t.innerHeight), o = r + (n?.width ?? t.innerWidth), s = (e) => e.parentElement ?? e.parentNode?.host ?? e.parentNode;
	for (let n = s(e); n; n = s(n)) {
		if (!n.getBoundingClientRect) continue;
		let e = t.getComputedStyle(n);
		if (e.display === "contents" || !/auto|scroll|hidden|clip/u.test(e.overflowY)) continue;
		let r = n.getBoundingClientRect(), o = r.top + (n.clientTop ?? 0);
		i = Math.max(i, o), a = Math.min(a, o + (n.clientHeight ?? r.height));
	}
	return {
		left: r,
		right: o,
		top: i,
		bottom: a
	};
}
function w(e) {
	let t = /* @__PURE__ */ new Map(), n = /* @__PURE__ */ new WeakSet(), r = !1, i = (e) => String(e?.tagName ?? e?.tag ?? "").toLowerCase(), a = (e) => Array.from(e?.children ?? []), o = (e) => {
		let t = a(e), n = t.find((e) => i(e) === "summary"), r = t.find((e) => e !== n), o = [], s = (e) => {
			if (i(e) === "button") o.push(e);
			else for (let t of a(e)) s(t);
		};
		return r && s(r), {
			trigger: n,
			body: r,
			items: o
		};
	}, s = (e) => {
		let { trigger: t, body: n, items: r } = o(e);
		t?.setAttribute?.("aria-haspopup", "menu"), t?.setAttribute?.("aria-expanded", String(e.open === !0)), n?.setAttribute?.("role", "menu");
		for (let e of r) e.setAttribute?.("role", "menuitem"), e.setAttribute?.("tabindex", "-1");
	}, c = (t) => {
		let { body: n } = o(t), r = e?.defaultView;
		if (!n?.style || !t.getBoundingClientRect || !r?.getComputedStyle) return;
		for (let e of [
			"top",
			"bottom",
			"maxHeight",
			"overflowY",
			"boxSizing"
		]) n.style[e] = "";
		let i = t.getBoundingClientRect(), a = n.getBoundingClientRect(), s = Math.max(0, a.top - i.bottom), { top: c, bottom: l } = C(t, r), u = Math.max(0, i.top - c - s), d = Math.max(0, l - i.bottom - s), f = a.height > d && u > d;
		n.style.top = f ? "auto" : `${i.height + s}px`, n.style.bottom = f ? `${i.height + s}px` : "auto", n.style.maxHeight = `${f ? u : d}px`, n.style.boxSizing = "border-box", n.style.overflowY = "auto";
	}, l = (e) => {
		e.open = !1, n.delete(e), s(e);
	}, u = (e, t, n) => n.includes(e) || !n.length && e.contains?.(t?.target), d = (e) => {
		for (let n of t.keys()) n !== e && n.open && l(n);
		e.open = !0, s(e), n.has(e) || (c(e), n.add(e));
	}, f = (e) => {
		let n = t.get(e);
		n && (e.removeEventListener?.("toggle", n), l(e), t.delete(e));
	}, p = () => {
		for (let e of t.keys()) f(e);
	}, m = (e) => {
		let n = typeof e?.composedPath == "function" ? e.composedPath() : [];
		for (let r of t.keys()) {
			let t = u(r, e, n), i = t && o(r).items.some((t) => n.includes(t) || !n.length && t.contains?.(e?.target));
			r.open && (!t || i) && l(r);
		}
	}, h = (e) => {
		if (e.defaultPrevented || ![
			"Escape",
			"ArrowDown",
			"ArrowUp",
			"Home",
			"End"
		].includes(e.key)) return;
		let n = typeof e?.composedPath == "function" ? e.composedPath() : [], r = [...t.keys()].find((t) => u(t, e, n));
		if (!r || e.key === "Escape" && !r.open) return;
		let { trigger: i, items: a } = o(r);
		if (e.key === "Escape") l(r), i?.focus?.({ preventScroll: !0 });
		else {
			let t = a.filter((e) => !e.disabled && !e.hidden);
			if (!t.length || !r.open && ["Home", "End"].includes(e.key)) return;
			let i = t.findIndex((t) => n.includes(t) || t === e.target), s = e.key === "ArrowUp" ? -1 : 1, c = e.key === "Home" ? 0 : e.key === "End" ? t.length - 1 : i < 0 ? s < 0 ? t.length - 1 : 0 : (i + s + t.length) % t.length;
			d(r), t[c]?.focus?.({ preventScroll: !0 });
			let l = o(r).body, u = t[c];
			if (l?.getBoundingClientRect && u?.getBoundingClientRect) {
				let e = l.getBoundingClientRect(), t = u.getBoundingClientRect();
				t.top < e.top ? l.scrollTop -= e.top - t.top : t.bottom > e.bottom && (l.scrollTop += t.bottom - e.bottom);
			}
		}
		e.preventDefault?.(), e.stopPropagation?.();
	};
	return Object.freeze({
		reset: p,
		register(e) {
			if (t.has(e)) return e;
			let n = () => {
				e.open ? d(e) : l(e);
			};
			return t.set(e, n), e.addEventListener?.("toggle", n), queueMicrotask(() => {
				t.has(e) && s(e);
			}), e;
		},
		unregister: f,
		activate() {
			if (!(r || typeof e?.addEventListener != "function")) {
				e.addEventListener("click", m), e.addEventListener("keydown", h, !0);
				for (let e of t.keys()) s(e);
				r = !0;
			}
		},
		deactivate() {
			r && (e.removeEventListener?.("click", m), e.removeEventListener?.("keydown", h, !0)), r = !1, p();
		}
	});
}
//#endregion
export { o as _, b as a, f as c, d, l as f, a as g, i as h, y as i, u as l, r as m, C as n, c as o, s as p, S as r, m as s, w as t, h as u };
