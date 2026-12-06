/**
 * 记忆管家 · 翻译中转服务（Zeabur / 任意 Node 容器都能跑）
 *
 * 作用：App 只认这一个地址，百度的 APPID / 密钥只存在环境变量里。
 * 开关：环境变量 SWITCH=off 时直接拒绝，App 不用发版就能停用中转。
 *
 * 环境变量：
 *   BD_APPID  百度翻译 APPID
 *   BD_KEY    百度翻译密钥
 *   SWITCH    on / off（不填按 on）
 *
 * 请求（POST，JSON）：
 *   {"type":"text","from":"zh","to":"en","q":"你好"}
 *   {"type":"voice","from":"zh","to":"en","voice":"<pcm base64>"}
 *   {"type":"picture","from":"zh","to":"en","image":"<jpg base64>"}
 *
 * 返回：{"ok":1,"target":"Hello"} / {"ok":1,"source":..,"target":..,"tts":..}
 */
const crypto = require('crypto');
const http = require('http');
const https = require('https');

const APPID = process.env.BD_APPID;
const KEY = process.env.BD_KEY;
const SWITCH = (process.env.SWITCH || 'on').toLowerCase();

const md5 = s => crypto.createHash('md5').update(s).digest('hex');

function send(url, headers, body) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const r = https.request({
      hostname: u.hostname,
      path: u.pathname + u.search,
      method: 'POST',
      headers: Object.assign({ 'Content-Length': Buffer.byteLength(body) }, headers)
    }, res => {
      const c = [];
      res.on('data', d => c.push(d));
      res.on('end', () => resolve(Buffer.concat(c).toString('utf8')));
    });
    r.on('error', reject);
    r.write(body);
    r.end();
  });
}

const salt = () => String(Math.floor(100000 + Math.random() * 899999));

async function text(q, from, to) {
  const s = salt();
  const sign = md5(APPID + q + s + KEY);
  const body = `q=${encodeURIComponent(q)}&from=${from}&to=${to}&appid=${APPID}&salt=${s}&sign=${sign}`;
  const r = await send('https://fanyi-api.baidu.com/api/trans/vip/translate',
    { 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8' }, body);
  const o = JSON.parse(r);
  if (o.error_code) throw new Error('百度 ' + o.error_code + ' ' + o.error_msg);
  return o.trans_result.map(x => x.dst).join('\n');
}

async function voice(voiceB64, from, to) {
  const ts = String(Math.floor(Date.now() / 1000));
  const sign = crypto.createHmac('sha256', KEY).update(APPID + ts + voiceB64).digest('base64');
  const body = JSON.stringify({ from, to, format: 'pcm', voice: voiceB64 });
  const r = await send('https://fanyi-api.baidu.com/api/trans/v2/voicetrans',
    { 'Content-Type': 'application/json', 'X-Appid': APPID, 'X-Timestamp': ts, 'X-Sign': sign }, body);
  const o = JSON.parse(r);
  if (o.code !== 0) throw new Error('百度 ' + o.code + ' ' + o.msg);
  return o.data;
}

async function picture(imgBuf, from, to) {
  const s = salt();
  const sign = md5(APPID + md5(imgBuf) + s + 'APICUID' + 'mac' + KEY);
  const b = '----jygj' + Date.now();
  const parts = [];
  const f = (k, v) => parts.push(Buffer.from(
    `--${b}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
  f('from', from); f('to', to); f('appid', APPID); f('salt', s);
  f('cuid', 'APICUID'); f('mac', 'mac'); f('version', '3'); f('paste', '1'); f('sign', sign);
  parts.push(Buffer.from(
    `--${b}\r\nContent-Disposition: form-data; name="image"; filename="p.jpg"\r\nContent-Type: image/jpeg\r\n\r\n`));
  parts.push(imgBuf);
  parts.push(Buffer.from(`\r\n--${b}--\r\n`));
  const body = Buffer.concat(parts);
  const r = await send('https://fanyi-api.baidu.com/api/trans/sdk/picture',
    { 'Content-Type': 'multipart/form-data; boundary=' + b }, body);
  const o = JSON.parse(r);
  if (o.error_code !== '0' && o.error_code !== 0) throw new Error('百度 ' + o.error_code + ' ' + o.error_msg);
  return { src: o.data.sumSrc, dst: o.data.sumDst, paste: o.data.pasteImg };
}

/** 真正的业务处理，入参是原始 JSON 字符串，返回 {statusCode, headers, body} */
async function handle(raw) {
  const out = (code, obj) => ({
    statusCode: code,
    headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' },
    body: JSON.stringify(obj)
  });

  if (SWITCH === 'off') return out(200, { ok: 0, error: '中转已关闭' });
  if (!APPID || !KEY) return out(200, { ok: 0, error: '服务端没配 BD_APPID / BD_KEY' });

  try {
    const p = JSON.parse(raw || '{}');
    const from = p.from || 'zh';
    const to = p.to || 'en';

    if (p.type === 'voice') {
      const d = await voice(p.voice, from, to);
      return out(200, { ok: 1, source: d.source, target: d.target, tts: d.target_tts });
    }
    if (p.type === 'picture') {
      const d = await picture(Buffer.from(p.image, 'base64'), from, to);
      return out(200, { ok: 1, source: d.src, target: d.dst, paste: d.paste });
    }
    const t = await text(p.q, from, to);
    return out(200, { ok: 1, target: t });
  } catch (e) {
    return out(200, { ok: 0, error: String((e && e.message) || e) });
  }
}

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Allow-Methods': 'POST, GET, OPTIONS'
};

const server = http.createServer((req, res) => {
  if (req.method === 'OPTIONS') {
    res.writeHead(204, cors);
    return res.end();
  }
  // 健康检查：/、/health、/ping 都回一句 ok，方便看服务有没有醒着
  if (req.method === 'GET') {
    res.writeHead(200, Object.assign({ 'Content-Type': 'application/json' }, cors));
    return res.end(JSON.stringify({
      ok: 1,
      service: 'jygj-translate-proxy',
      switch: SWITCH,
      appid: APPID ? 'set' : 'missing',
      time: new Date().toISOString()
    }));
  }
  const chunks = [];
  req.on('data', c => chunks.push(c));
  req.on('end', async () => {
    const r = await handle(Buffer.concat(chunks).toString('utf8'));
    res.writeHead(r.statusCode, Object.assign({}, cors, r.headers));
    res.end(r.body);
  });
});

const PORT = process.env.PORT || 8080;
server.listen(PORT, () => console.log('listening on ' + PORT));
