import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';

const pkg = JSON.parse(await readFile(new URL('../package.json',import.meta.url),'utf8'));
const queries = [
  'magpie-doubao-work','Magpie','豆包','豆包工作','豆包插件','豆包工作插件',
  'Doubao','Doubao Work','Doubao Work Plugin','doubao-work','doubaowork',
  'Magpie 豆包工作','Magpie provider plugin','provider plugin','供应商插件',
  'browser login','浏览器登录','JSON','导入','OpenAI','text chat','SSE','streaming',
  '流式','quotas','额度','daily check-in','自动签到','Windows','Linux','macOS',
  'function tools','工具调用','dsh',
];

test('独立插件的名称、入口与中英文元数据满足 Magpie 字段约束',async () => {
  assert.equal(pkg.name,'magpie-doubao-work');
  assert.equal(pkg.main,'./magpie/index.mjs');
  // The repository is whatever this copy declares, as long as it is a real
  // GitHub repository and the homepage agrees with it — a fixed upstream URL
  // would fail a fork for being a fork.
  assert.match(pkg.repository.url,/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+?(\.git)?$/);
  assert.equal(pkg.repository.url.replace(/\.git$/,''),pkg.homepage.replace(/#.*$/,''));
  assert(Buffer.byteLength(pkg.magpie.name) <= 80);
  for (const language of ['zh','en']) {
    assert(Buffer.byteLength(pkg.magpie.summary[language]) <= 300,language+' summary exceeds 300 bytes');
    assert(!pkg.magpie.summary[language].includes('\n'));
  }
  assert(pkg.keywords.includes('magpie-plugin'));
  assert(pkg.keywords.includes('豆包工作'));
  const module = await import('../magpie/index.mjs');
  assert.equal(typeof module.default,'function');
  const plugin = await module.default({client:{}}), config = {};
  plugin.config(config);
  assert(config.provider.doubaowork.name.includes('豆包工作'));
  assert(config.provider.doubaowork.name.includes('Doubao Work'));
});

// Matches the fields and substring comparison in Magpie's plugins.js.
for (const language of ['zh','en']) {
  test(language+' 界面的中英文名称、别名与常用词组可检索',() => {
    const listing = {name:pkg.magpie.name,package:'github:3294798852/magpie-doubao-work',
      summary:pkg.magpie.summary,github:{owner:'3294798852'}};
    const summary = listing.summary[language] || listing.summary.en || '';
    const haystack = [listing.name,listing.package,summary,'','',listing.github.owner].join(' ').toLowerCase();
    for (const query of queries) assert(haystack.includes(query.trim().toLowerCase()),language+': '+query);
  });
}

test('登录链接不写死任何主机：默认是豆包官网，可由环境变量指向别处',async () => {
  const {readFile} = await import('node:fs/promises');
  const source = await readFile(new URL('../magpie/provider.mjs',import.meta.url),'utf8');
  // An address baked into the plugin would be one machine's deployment detail,
  // and a wrong link everywhere else.
  assert(!/https?:\/\/(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?\//.test(source), '插件源码里不应出现 IP 地址');
  const before = process.env.DOUBAO_SIGNIN_URL;
  try {
    delete process.env.DOUBAO_SIGNIN_URL;
    const module = await import(`../magpie/index.mjs?nohost=${Math.random()}`);
    const plugin = await module.default({client:{}});
    const plain = await plugin.auth.methods[0].authorize();
    assert.equal(plain.url,'https://www.doubao.com/chat/');
    process.env.DOUBAO_SIGNIN_URL = 'http://192.0.2.10:9999/';
    const configured = await plugin.auth.methods[0].authorize();
    assert.equal(configured.url,'http://192.0.2.10:9999/');
  } finally {
    if (before === undefined) delete process.env.DOUBAO_SIGNIN_URL; else process.env.DOUBAO_SIGNIN_URL = before;
  }
});
