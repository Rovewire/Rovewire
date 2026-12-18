const field = (tag, text, color = '') => {
  const el = document.createElement(tag);
  el.textContent = text;
  el.className = color;
  return el;
};
function card(name, row, model) {
  const proof = row.proof;
  const ok = row.status === 'connected';
  const article = document.createElement('article');
  const title = field('h2',name);
  title.append(field('small',ok ? '● 已连接' : row.status || '检查中',ok ? 'good' : 'warn'));
  let message = '尚未验证';
  if (!row.credentials) message = '缺少本机凭据';
  else if (proof?.verified) message = '已收到标记回复';
  else if (proof?.http === 403) message = 'HTTP 403 · 无权访问指定模型';
  else if (proof?.http >= 400) message = '提供商返回 HTTP ' + proof.http;
  else if (proof) message = '未通过 · ' + (proof.error || '尚无有效回执');
  article.append(title,field('label',row.catalogModel ? '宿主模型目录' : '指定模型'),field('code',row.catalogModel || model),
    field('label','提供商返回的模型'),field('code',proof?.providerModel || '未收到模型回执'),
    field('label','最近一次标记验证'),field('b',message,proof?.verified ? 'good' : 'warn'));
  if (proof?.at) article.append(field('p',new Date(proof.at).toLocaleString() + '　' + proof.marker));
  return article;
}
async function refresh() {
  const gateway = document.querySelector('#gateway');
  const section = document.querySelector('section');
  try {
    const res = await fetch('/status',{signal:AbortSignal.timeout(3000)});
    if (!res.ok) throw Error();
    const data = await res.json();
    gateway.textContent = 'Gateway　' + (data.gateway === 'connected' ? '已连接' : data.gateway) +
      '　·　d1api.xin/v1';
    section.replaceChildren(card('DSH',data.dsh,data.model),card('Pi',data.pi,data.model));
    document.querySelector('#time').textContent = '更新于 ' + new Date().toLocaleTimeString();
  } catch {
    gateway.textContent = '本机服务不可达，请检查启动状态。';
    section.replaceChildren();
  } finally { setTimeout(refresh,3000); }
}
refresh();
