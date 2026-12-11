// 三处并行检验之「复核端 API 场景检验」。
// 对运行中的服务（同一份固定种子台网集）顺序演练：
//   目录升级 → 旧视图迟读 → 标定锁拦停西坡 → 配额耗尽拦停北岭
//   → 东翼正常有额度照旧签出 → 同站新版目录出第二张单 → 旧单改删全拒且哈希不变。

export async function runApiChecks(baseUrl) {
  const checks = [];
  const timeline = [];
  const record = (name, ok, detail = {}) => {
    checks.push({ name, ok: !!ok, detail });
    timeline.push({ name, ok: !!ok });
  };

  const call = async (method, path, body) => {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    let json = null;
    const text = await res.text();
    try { json = text ? JSON.parse(text) : null; } catch { json = { raw: text }; }
    return { status: res.status, json, headers: res.headers };
  };

  // 0. 健康与重置到干净演练态
  const health = await call('GET', '/api/health');
  record('健康检查 200 且种子固定', health.status === 200 && health.json.seed === 20261211, health.json);

  await call('POST', '/api/admin/reset', {});
  let st = (await call('GET', '/api/stations')).json.stations;
  record('重置后目录回到 v1 且 6 站', (await call('GET', '/api/catalog/versions')).json.versions.length === 1
    && (await call('GET', '/api/catalog/versions')).json.current === 'CAT-NET-20261211-v1',
  (await call('GET', '/api/catalog/versions')).json);

  // 套用标准对照场景：西坡标定检修开、北岭配额 0、东翼正常 5 额度
  await call('POST', '/api/admin/scenario/lock-quota', {});
  st = (await call('GET', '/api/stations')).json.stations;
  const xp = st.find((s) => s.id === 'XP-02');
  const bl = st.find((s) => s.id === 'BL-01');
  const dy = st.find((s) => s.id === 'DY-04');
  record('场景开关就位：西坡检修 / 北岭零配额 / 东翼正常有额度',
    xp.maintenance === true && bl.quotaRemaining === 0 && dy.maintenance === false && dy.quotaRemaining === 5,
    { xp: { maintenance: xp.maintenance, quota: xp.quotaRemaining }, bl: { quota: bl.quotaRemaining }, dy: { maintenance: dy.maintenance, quota: dy.quotaRemaining } });

  const v1 = 'CAT-NET-20261211-v1';

  // 1. 标定检修锁：西坡签发立拒
  const xpSign = await call('POST', '/api/reviews', { stationId: 'XP-02', catalogVersion: v1, reviewer: '检验员' });
  record('西坡（标定检修开启）签发被 422 CALIBRATION_LOCKED 立拒',
    xpSign.status === 422 && xpSign.json.code === 'CALIBRATION_LOCKED',
    { status: xpSign.status, code: xpSign.json.code, message: xpSign.json.message });

  // 2. 配额耗尽：北岭签发立拒
  const blSign = await call('POST', '/api/reviews', { stationId: 'BL-01', catalogVersion: v1, reviewer: '检验员' });
  record('北岭（配额 0）签发被 422 QUOTA_EXHAUSTED 立拒',
    blSign.status === 422 && blSign.json.code === 'QUOTA_EXHAUSTED',
    { status: blSign.status, code: blSign.json.code, message: blSign.json.message });

  // 拒绝不扣配额、不产生台账
  let reviews = (await call('GET', '/api/reviews')).json.reviews;
  st = (await call('GET', '/api/stations')).json.stations;
  const xp2 = st.find((s) => s.id === 'XP-02');
  const bl2 = st.find((s) => s.id === 'BL-01');
  record('两次拦截均未生成复核单且未扣配额', reviews.length === 0
    && xp2.quotaRemaining === xp.quotaRemaining && bl2.quotaRemaining === 0,
    { reviewCount: reviews.length, xpQuota: xp2.quotaRemaining, blQuota: bl2.quotaRemaining });

  // 3. 东翼（旁边正常观测且有额度）不受牵连，照旧签出 v1 单 R1
  const dyPickV1 = (await call('GET', `/api/catalog?version=${v1}`)).json.catalog.stations
    .find((s) => s.stationId === 'DY-04').pick;
  const dySign1 = await call('POST', '/api/reviews', {
    stationId: 'DY-04', catalogVersion: v1, pickId: dyPickV1.id, reviewer: '值班员·林', note: '东翼 P 波清晰',
  });
  record('东翼台 DY-04 正常签出 v1 复核单（201，配额 5→4）',
    dySign1.status === 201 && dySign1.json.review.catalogVersion === v1
    && dySign1.json.review.stationId === 'DY-04' && dySign1.json.quotaRemaining === 4
    && dySign1.json.review.sealed === true,
    { status: dySign1.status, code: dySign1.json.code, id: dySign1.json.review?.id, quota: dySign1.json.quotaRemaining });
  const r1Id = dySign1.json.review.id;
  const r1HashBefore = dySign1.json.review.recordHash;

  // 4. 目录升级 v2（同一份采样集，精修参数二次拾取）
  const up = await call('POST', '/api/admin/catalog/upgrade', { revisionNote: '检验触发：目录升级' });
  const v2 = up.json.catalog.version;
  record('目录升级生成 v2 且当前版本切换',
    up.status === 201 && v2 === 'CAT-NET-20261211-v2' && up.json.state.currentCatalog === v2,
    { v2, versions: (await call('GET', '/api/catalog/versions')).json.versions.map((v) => v.version) });
  // v1 旧快照仍可只读迟读，且拾取内容冻结
  const v1ReadAgain = await call('GET', `/api/catalog?version=${v1}`);
  const v1PickAgain = v1ReadAgain.json.catalog.stations.find((s) => s.stationId === 'DY-04').pick;
  record('旧目录 v1 快照仍可读取且拾取冻结不变',
    v1ReadAgain.status === 200 && v1PickAgain.id === dyPickV1.id && v1PickAgain.sample === dyPickV1.sample,
    { v1Pick: v1PickAgain.sample, original: dyPickV1.sample });

  // 5. 旧视图迟读：持 v1 的晚到签发必须被 409 拒绝，且不得改动 R1/台账
  const staleSign = await call('POST', '/api/reviews', {
    stationId: 'DY-04', catalogVersion: v1, pickId: dyPickV1.id, reviewer: '旧视图值班员',
  });
  const r1AfterStale = (await call('GET', `/api/reviews/${r1Id}`)).json.review;
  reviews = (await call('GET', '/api/reviews')).json.reviews;
  record('旧视图(v1)迟读签发被 409 CATALOG_SUPERSEDED 拒绝并提示新版',
    staleSign.status === 409 && staleSign.json.code === 'CATALOG_SUPERSEDED' && staleSign.json.currentVersion === v2,
    { status: staleSign.status, code: staleSign.json.code, current: staleSign.json.currentVersion });
  record('迟读拒绝未新增单据，R1 哈希与内容保持冻结',
    reviews.length === 1 && r1AfterStale.recordHash === r1HashBefore && r1AfterStale.reviewer === '值班员·林',
    { reviewCount: reviews.length, hashSame: r1AfterStale.recordHash === r1HashBefore });

  // 6. 按新版 v2 为同一台站东翼出具新版复核单 R2
  const dyCatalogV2 = (await call('GET', `/api/catalog?version=${v2}`)).json.catalog;
  const dyPickV2 = dyCatalogV2.stations.find((s) => s.stationId === 'DY-04').pick;
  const dySign2 = await call('POST', '/api/reviews', {
    stationId: 'DY-04', catalogVersion: v2, pickId: dyPickV2.id, reviewer: '值班员·林', note: '按修订目录复核',
  });
  record('同一东翼台随目录 v2 出具新版复核单 R2（201，配额 4→3）',
    dySign2.status === 201 && dySign2.json.review.catalogVersion === v2
    && dySign2.json.review.stationId === 'DY-04' && dySign2.json.review.id !== r1Id
    && dySign2.json.quotaRemaining === 3,
    { id: dySign2.json.review?.id, version: dySign2.json.review?.catalogVersion, quota: dySign2.json.quotaRemaining });

  // 7. 旧单彻底落锁：PUT/PATCH/DELETE 全部 405，内容哈希不变；哈希链自检通过
  const methods = ['PUT', 'PATCH', 'DELETE'];
  const mutationResults = [];
  for (const m of methods) {
    const r = await call(m, `/api/reviews/${r1Id}`, { reviewer: '篡改者' });
    mutationResults.push({ method: m, status: r.status, code: r.json?.code });
  }
  const r1Final = (await call('GET', `/api/reviews/${r1Id}`)).json.review;
  const verify = (await call('GET', '/api/reviews/verify')).json.ledger;
  record('对旧单的 PUT/PATCH/DELETE 均被 405 METHOD_NOT_ALLOWED 拒绝',
    mutationResults.every((r) => r.status === 405 && r.code === 'METHOD_NOT_ALLOWED'), mutationResults);
  record('R1 旧单哈希不变且台账哈希链校验通过（2 张单）',
    r1Final.recordHash === r1HashBefore && verify.ok === true && verify.count === 2,
    { hashSame: r1Final.recordHash === r1HashBefore, ledger: verify });

  // 8. 配额耗尽路径：把东翼配额置 0 后签发立拒；西坡检修锁仍优先/持续拦截
  await call('POST', '/api/admin/stations/DY-04/flags', { quotaRemaining: 0, quotaTotal: 5 });
  const dyExhaust = await call('POST', '/api/reviews', { stationId: 'DY-04', catalogVersion: v2, reviewer: '检验员' });
  const xpStillLocked = await call('POST', '/api/reviews', { stationId: 'XP-02', catalogVersion: v2, reviewer: '检验员' });
  record('东翼配额耗尽后签发被 QUOTA_EXHAUSTED 立拒',
    dyExhaust.status === 422 && dyExhaust.json.code === 'QUOTA_EXHAUSTED',
    { status: dyExhaust.status, code: dyExhaust.json.code });
  record('西坡标定锁在目录升级后依然拦截（与配额无关）',
    xpStillLocked.status === 422 && xpStillLocked.json.code === 'CALIBRATION_LOCKED',
    { status: xpStillLocked.status, code: xpStillLocked.json.code });

  // 9. 非法入参/未知资源
  const unknownStation = await call('POST', '/api/reviews', { stationId: 'NOPE', catalogVersion: v2 });
  const unknownVersion = await call('POST', '/api/reviews', { stationId: 'DY-04', catalogVersion: 'v999' });
  const badBody = await call('POST', '/api/reviews', {});
  record('未知台站/未知目录/空请求分别 404/404/400',
    unknownStation.status === 404 && unknownVersion.status === 404 && badBody.status === 400,
    { unknownStation: unknownStation.status, unknownVersion: unknownVersion.status, badBody: badBody.status });

  // 10. 管理口仅回环（本机服务本身绑定回环，这里验证状态接口可用且台账仍为 2 单）
  const adminState = await call('GET', '/api/admin/state');
  record('演练管理状态可用且台账保持 2 张落锁单',
    adminState.status === 200 && adminState.json.state.reviewCount === 2 && adminState.json.state.ledger.ok,
    { reviewCount: adminState.json.state?.reviewCount });

  const passed = checks.every((c) => c.ok);
  return { suite: 'api', passed, baseUrl, checks, timeline, artifacts: { r1Id, v1, v2 } };
}
