import { segmentEchoText } from './text.js';
import { exactSpans, paragraphExcerpt } from '../story-source.js';
import { plotClueSteps } from './clues.js';
import { chooseEvidence } from './evidence.js';

// The echo policy uses textual witnesses, not a persistent object identity graph.
const genericPeople = /^(?:你|我|他|她|他们|她们|某人|男人|女人|女伴|男伴|伴侣|姑姑|叔叔|阿姨|婶婶|伯父|伯母|外公|外婆|奶奶|爷爷|姨妈|场务|化妆师|女演员|男演员|演员|小姑娘|小孩|男孩|女孩|少年|少女|孩子|父亲|母亲|哥哥|姐姐|弟弟|妹妹|老板|老师|医生|秘书|先生|小姐|殿下|陛下|助理|队长|大人|管家|侍卫|修女|主教|司机|保姆|店员|客人|工作人员|员工|保镖|记者|警察|护士|医生|导演|影帝|组长|服务员|守卫|侍从|士兵|女仆)$/u;
const personRole = /(?:的|某|不知名|陌生|匿名|一名|临时|路过|男性|女性|侍卫|警卫|工作人员|佣人|工坊|工作室|事务所|公司|医院|公寓|教堂|饭店|酒店)$/u;
const everydayPlace = /^(?:房间|卧室|客厅|厨房|浴室|洗手间|卫生间|厕所|宿舍|办公室|会议室|休息室|餐厅|公寓|家里|大门|门口|街道|走廊|过道|现场|楼梯|车内|车库|地下车库|停车场|店里|后台|前台|舞台|庭院|院子|商店|街口|街边|包厢|房门|病房|阳台|窗边|桌边|门外|屋里|屋内|车里|办公室内|玄关|套房|主卧|次卧|茶室|办公区|开放办公区|楼下|楼上|侧翼通道|主舞台|日料店|外景地)$/u;
const landmarkAlias = /^(?:教堂|钟楼|城门|花园|广场|码头|酒吧|咖啡馆|旅馆|医院|学校|公司)$/u;
const nameSeparator = /[·・•]/u;
const stops = new Set(['一个','一声','一眼','一下','一点','一种','一瞬','这个','那个','这样','那样','然后','已经','还是','只是','没有','自己','什么','怎么','因为','所以','但是','却是','似乎','仿佛','觉得','知道','看着','看向','声音','东西','动作','眼神','目光','眼睛','说话','开口','低声','轻声']);
const objectHeads = '笔记本|记事本|账本|册子|书册|手稿|卷轴|钥匙|锁匙|钥匙扣|戒指|印章|徽章|勋章|令牌|玉佩|吊坠|挂坠|项链|手链|手镯|匕首|短剑|长剑|长刀|怀表|手表|胸针|耳环|信封|信件|纸条|书信|照片|相片|契约|文书|名册|地图|香囊|护符|符咒|扇子|发簪|发钗|盒子|木匣|匣子|首饰|公文包|手提箱|钱包|卡片|名片|门卡|船票|车票|封条|围巾|手帕|手机|相机|录像带|录音笔|钢笔|羽毛笔|药瓶|面具|雕像|瓶子';
// A bare class noun or one material alone is too weak. Prefer a repeated physical description.
const color = '(?:深红|暗红|墨绿|深蓝|浅蓝|藏蓝|暗紫|灰白|乌黑|雪白|银白|金黄|银色|金色|红|黑|白|灰|蓝|绿|紫|黄|褐|棕|青)(?:色)?';
const material = '(?:天鹅绒|皮革|羊皮|牛皮|亚麻|黄铜|青铜|红铜|乌木|檀木|桃木|金属|丝绸|丝绒|铁皮|皮质|水晶|翡翠|珍珠|玻璃|青瓷|绸缎|陶瓷|布|铜|银|金|铁|木|皮|纸|玉|绒|丝|瓷|石)';
const feature = '(?:缺角|缺口|豁口|残缺|磨损|磨旧|磨亮|掉漆|褪色|斑驳|裂纹|断裂|折断|破旧|破损|陈旧|古旧|泛黄|发黄|生锈|锈迹|刻花|雕花|镂空|镶嵌|镶金|镀金|镀银|金边|银边|绣花|绣字|手写|烧焦|染血|带血|血迹|缠线|缠绳|封蜡|火漆)';
const objectPattern = new RegExp(`(?:(?:${feature}|${color}|${material})(?:的)?){1,3}(?:制|质|制成的)?(?:${objectHeads})`, 'gu');
const headPattern = new RegExp(`(?:${objectHeads})$`, 'u');
const featurePattern = new RegExp(feature, 'u');
const pairedModifier = new RegExp(`(?:${color})(?:的)?(?:${material})`, 'u');
const oneMaterial = new RegExp(`^(?:${material})(?:的|质|制)?$`, 'u');
const distinctiveModifier = modifier => featurePattern.test(modifier) || !oneMaterial.test(modifier) && pairedModifier.test(modifier);
const otherObject = /(?:另(?:一|两|[一两三四五六七八九十])?(?:把|枚|本|件|封|张|只|块|条|个|册|柄|支)?|第二(?:把|枚|本|件|封|张|只|块|条|个|册|柄|支)|新(?:买|配|做|刻|造|换|打|制|的)|不同(?:的)?|又一(?:把|枚|本|件|封|张|只|块|条|个|册|柄|支))[^，。；！？、\n]{0,5}$/u;
const directReference = /(?:[那这](?:把|枚|本|件|封|张|只|块|条|个|册|柄|支)|原先的?|当年的?|上次的?|之前的?|熟悉的?|还给|递回|归还|拿回|带回|找回|取回|交还)[\s“‘「]*$/u;


function validLabel(entity, label) {
  if (/^\d+$/u.test(label) || !/^[\p{Script=Han}\p{Script=Latin}\d·・• _'-]{2,30}$/u.test(label)) return false;
  if (/^[\p{Script=Latin}\d _'-]+$/u.test(label) && label.length < 3) return false;
  if (entity.kind === 'person') return !genericPeople.test(label) && !personRole.test(label)
    && (entity.nameKind !== 'temporary');
  if (!everydayPlace.test(label) && !landmarkAlias.test(label)) return !/^(?:某|这里|那里|一个|另一|新的|临时|未知|当前)/u.test(label);
  // A short place alias is usable only under a qualified identity, and each floor still needs that ID.
  return landmarkAlias.test(label) && entity.name !== label && entity.name.length >= label.length + 2 && entity.name.endsWith(label);
}

function labelsOf(entity) {
  const labels = new Set([entity.name, ...(entity.labels ?? [])]);
  if (entity.kind === 'person') for (const label of [...labels]) {
    const first = label.split(nameSeparator)[0];
    if (first !== label && first.length >= 2) labels.add(first);
  }
  return [...labels].filter(label => validLabel(entity, label));
}

function mentions(row) {
  const owners = new Map(), candidates = [];
  const catalog = row.catalog;
  if (catalog && !catalogOwners.has(catalog)) {
    const labels = new Map();
    for (const entity of catalog) for (const term of labelsOf(entity)) {
      if (!labels.has(term)) labels.set(term,[]);
      labels.get(term).push(entity);
    }
    catalogOwners.set(catalog,labels);
  }
  for (const entity of row.entities ?? []) for (const term of labelsOf(entity)) {
    if (!owners.has(term)) owners.set(term, new Set());
    owners.get(term).add(entity.id);
    if (!entity.supported) continue;
    candidates.push({ entity, term });
  }
  const found = [];
  for (const { entity, term } of candidates) {
    if (catalog ? catalogOwners.get(catalog).get(term).filter(owner=>owner.knownOrder<=row.order).length!==1 : owners.get(term).size!==1) continue;
    for (const span of exactSpans(row.text, term)) found.push({ ...span, term, entityId: entity.id, kind: entity.kind, name: entity.name });
  }
  // A shorter alias inside the literal full name is not a second mention.
  found.sort((a, b) => a.start - b.start || b.end - a.end);
  const visible = [];
  for (const hit of found) if (!visible.some(item => hit.start >= item.start && hit.end <= item.end)) visible.push(hit);
  return visible;
}

const catalogOwners = new WeakMap();
const mentionCache = new WeakMap();
function rowMentions(row) {
  if (!mentionCache.has(row)) mentionCache.set(row, mentions(row));
  return mentionCache.get(row);
}

function nearby(text, start, end, radius) {
  return text.slice(Math.max(0, start - radius), Math.min(text.length, end + radius));
}

function contextWords(text, term) {
  const words = new Set();
  for (const item of segmentEchoText(text.replaceAll(term, ' '))) {
    if (!item.isWordLike || item.segment.length < 2 || stops.has(item.segment) || /^\d+$/u.test(item.segment)) continue;
    words.add(item.segment);
  }
  return words;
}

function contextualOverlap(a, b) {
  return [...a].filter(word => b.has(word)).length;
}

function unitMatch(row, candidate) {
  return row.units.findIndex(unit => candidate.start >= unit.start && candidate.end <= unit.end);
}

function* previousIdentity(index, row, candidate) {
  const hits = [];
  // A historical alias must have appeared in an earlier, independently supported floor.
  for (const document of index.documentsForEntity(candidate.entityId,row.order)) {
    yield;
    if (document.order >= row.order) break;
    if (document.duplicateOf) continue;
    const same = rowMentions(document).filter(mention => mention.entityId === candidate.entityId);
    const here = same.map(mention => ({ document, ...mention, unitIndex: unitMatch(document, mention) }))
      .filter(hit => hit.unitIndex >= 0);
    if (here.length && row.order - document.order < 6) return [];
    hits.push(...here.reverse());
  }
  return hits.reverse();
}

function objectCandidates(row, { includeAlternate = false } = {}) {
  return [...row.text.matchAll(objectPattern)].flatMap(match => {
    const term = match[0], head = term.match(headPattern)?.[0];
    const prefix = row.text.slice(Math.max(0, match.index - 14), match.index);
    if (!head || !distinctiveModifier(term.slice(0, -head.length)) || !includeAlternate && otherObject.test(prefix)) return [];
    return [{ start: match.index, end: match.index + term.length, term, head, kind: 'object', name: term }];
  });
}

function previousObject(index, row, candidate) {
  const currentContext = nearby(row.text, candidate.start, candidate.end, 35);
  const referredTo = directReference.test(row.text.slice(Math.max(0, candidate.start - 16), candidate.start));
  const historical = index.history(candidate.term, row.order);
  // A second explicitly introduced instance of this description makes the witness ambiguous.
  if (historical.some(hit => otherObject.test(hit.document.text.slice(Math.max(0, hit.start - 14), hit.start)))) return [];
  const currentPeople = new Set(rowMentions(row).filter(item => item.kind === 'person' && Math.abs(item.start - candidate.start) <= 105).map(item => item.entityId));
  return historical.filter(hit => {
    // Exact distinctive phrase alone is insufficient if embedded inside a different description.
    if (objectCandidates(hit.document, { includeAlternate: true }).some(item => item.start < hit.start && item.end >= hit.end)) return false;
    const sourcePeople = rowMentions(hit.document).filter(item => item.kind === 'person' && Math.abs(item.start - hit.start) <= 105);
    const commonPerson = sourcePeople.some(person => currentPeople.has(person.entityId));
    const sourceContext = contextWords(nearby(hit.document.text, hit.start, hit.end, 55), candidate.term);
    const targetContext = contextWords(currentContext, candidate.term);
    const overlap = contextualOverlap(sourceContext, targetContext);
    return referredTo || commonPerson && overlap >= 1 || overlap >= 3;
  }).map(hit => ({ ...hit, term: candidate.term }));
}

function* buildLink(index, row, candidate) {
  const matches = candidate.kind === 'object' ? previousObject(index, row, candidate) : yield* previousIdentity(index, row, candidate);
  if (!matches.length) return null;
  const last = matches.at(-1).document.order;
  const gap = row.order - last;
  // A continuously visible character or room should not interrupt ordinary reading.
  if (gap < (candidate.kind === 'object' ? 3 : 6)) return null;
  const ranked = yield* chooseEvidence(index, row, candidate, matches);
  if (!ranked.length) return null;
  const mostRecent = ranked.reduce((latest, item) => item.hit.document.order > latest.hit.document.order ? item : latest);
  const first = ranked[0];
  // The primary source is the strongest witness. The optional second must actually be earlier.
  const earlier = ranked.filter(item => item.hit.document.order < first.hit.document.order && item.hit.document.text !== first.hit.document.text);
  const chosen = earlier.length ? [first, earlier[0]] : [first];
  const overlap = first.overlap.length;
  if (candidate.kind !== 'object' && candidate.term.length === 2 && candidate.term !== candidate.name && overlap === 0 && mostRecent.hit.term !== candidate.term && !first.identity) return null;
  const priority = (candidate.kind === 'object' ? 9 : candidate.kind === 'place' ? 5 : 4)
    + Math.min(5, Math.log2(gap)) + Math.min(3, overlap) + Math.min(candidate.term.length, 7) * .25 + first.score;
  return {
    id: JSON.stringify([row.id, candidate.start, candidate.end]), start: candidate.start, end: candidate.end,
    term: candidate.term, kind: candidate.kind, name: candidate.name, priority,
    reason: first.reason,
    sources: chosen.map(({ hit, reason }) => ({ ...paragraphExcerpt(hit), term: hit.term, reason, id: JSON.stringify([row.id, row.fingerprint, candidate.start, hit.document.id, hit.document.fingerprint, hit.start]) })),
  };
}

function* echoSteps(index, rowId, confirmed) {
  const row = index.byId.get(rowId);
  if (!row || row.duplicateOf || row.isCurrent?.()===false) return [];
  const candidates = [...rowMentions(row), ...objectCandidates(row)];
  const seen = new Set(), links = [];
  for (const candidate of candidates) {
    yield;
    const key = candidate.entityId ?? candidate.term;
    if (seen.has(key) || unitMatch(row, candidate) === -1) continue;
    const link = yield* buildLink(index, row, candidate);
    if (!link) continue;
    seen.add(key); links.push(link);
  }
  for (const clue of yield* plotClueSteps(index, row, candidates, confirmed)) {
    if (!links.some(link => link.start < clue.end && link.end > clue.start)) links.push(clue);
  }
  links.sort((a, b) => b.priority - a.priority || a.start - b.start);
  const selected = [];
  for (const link of links) {
    if (selected.some(item => item.kind === link.kind && link.kind !== 'clue' || item.start < link.end && item.end > link.start)) continue;
    selected.push(link);
  }
  return selected.sort((a, b) => a.start - b.start).map(({ priority, ...link }) => link);
}



// Synchronous callers (tests and tooling) and the cooperative UI use one policy.
export function findEchoes(index, rowId, confirmed) {
  const steps = echoSteps(index, rowId, confirmed);
  let result = steps.next();
  while (!result.done) result = steps.next();
  return result.value;
}

export async function findEchoesCooperative(index, rowId, isCurrent = () => true, confirmed) {
  const steps = echoSteps(index, rowId, confirmed);
  let started = performance.now();
  for (let result = steps.next(); ; result = steps.next()) {
    if (result.done) return result.value;
    if (performance.now() - started < 8) continue;
    await new Promise(resolve => setTimeout(resolve, 0));
    if (!isCurrent()) return null;
    started = performance.now();
  }
}
