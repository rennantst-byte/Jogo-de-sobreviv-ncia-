/* ============================================================================
   Refúgio Z: servidor do modo online (Cloudflare Workers)

   O jogo é a página em /public. As chamadas do modo online chegam em /api.
   Um objeto só, o "mundo", guarda todos os jogadores num banco SQLite e
   resolve uma chamada por vez, então duas pessoas nunca compram a mesma peça.
   Honras, trocas, moeda e proteção são decididas aqui, nunca pelo navegador.
   ============================================================================ */
import { DurableObject } from 'cloudflare:workers';

const HORA = 3600e3, DIA = 24 * HORA, MUITO = 1e7, TAM = 420000;
/* conferência do código do dono. O código em si fica só com o dono do jogo */
const DONO = '24d7df92333a387fdebcf4cb3b20cbf2cc12f1faf1feb81b37313fc855884a86';

const TABELAS = [
  `create table if not exists jog(
     id integer primary key autoincrement, pub text not null unique, tk text not null unique, nome text not null, nomel text not null unique, abr text not null,
     hon integer not null default 100, vit integer not null default 0, der integer not null default 0, dvit integer not null default 0, dder integer not null default 0,
     fic integer not null default 0, pop integer not null default 0, forca integer not null default 0, rel integer not null default 0,
     adm integer not null default 0, ban integer not null default 0, prot integer not null default 0, un integer, tem integer not null default 0,
     est text not null default '{}', own text not null default '[]', snap_em integer, visto integer not null, criado integer not null)`,
  `create index if not exists jog_hon on jog(hon desc)`,
  `create index if not exists jog_fic on jog(fic desc)`,
  `create index if not exists jog_un on jog(un)`,
  `create table if not exists base(jog integer primary key, snap text not null)`,
  `create table if not exists loja(id integer primary key autoincrement, jog integer not null, t text not null, k text not null, n integer not null, p integer not null, criado integer not null)`,
  `create index if not exists loja_jog on loja(jog)`,
  `create table if not exists msg(id integer primary key autoincrement, jog integer not null, t text not null, d text not null default '{}', a text, lida integer not null default 0, rec integer not null default 0, em integer not null)`,
  `create index if not exists msg_jog on msg(jog,id desc)`,
  `create table if not exists luta(id integer primary key autoincrement, atk integer not null, def integer not null, em integer not null, fim integer, r text, saque text not null default '{}', ha integer, hd integer, da integer, dd integer)`,
  `create index if not exists luta_atk on luta(atk,em desc)`,
  `create index if not exists luta_def on luta(def,em desc)`,
  `create table if not exists un(id integer primary key autoincrement, nome text not null, nomel text not null unique, sig text not null unique, emb integer not null default 0, cor integer not null default 0, aberta integer not null default 1, lider integer not null, criado integer not null)`,
  `create table if not exists un_ped(un integer not null, jog integer not null, em integer not null, primary key(un,jog))`,
  `create table if not exists un_mur(id integer primary key autoincrement, un integer not null, jog integer not null, t text not null, d text not null default '{}', em integer not null)`,
  `create index if not exists un_mur_un on un_mur(un,id desc)`,
  `create table if not exists vit(id integer primary key autoincrement, t text not null, k text not null, p integer not null, novo integer not null default 0, ativo integer not null default 1, ate integer, criado integer not null)`,
  `create table if not exists pac(id integer primary key autoincrement, n integer not null, preco text not null, link text, ativo integer not null default 1)`,
  `create table if not exists cod(cod text primary key, n integer not null, usos integer not null default 1, usados integer not null default 0, por integer, criado integer not null)`,
  `create table if not exists cod_uso(cod text not null, jog integer not null, em integer not null, primary key(cod,jog))`,
  /* o jogo salvo de cada pessoa, com a cópia do dia anterior; os outros celulares da mesma pessoa; o código para continuar em outro celular */
  `create table if not exists cofre(dono text primary key, s text not null, rv integer not null, em integer not null, ap text not null, ts integer not null default 0, g text not null default '', n integer not null default 0, c integer not null default 0, ant text, ant_em integer, ant_n integer, ant_c integer)`,
  `create table if not exists chave(h text primary key, dono text not null, em integer not null)`,
  `create table if not exists resgate(cod text primary key, dono text not null unique, em integer not null)`,
  `create table if not exists lanc(id integer primary key autoincrement, jog integer not null, n integer not null, mot text not null, ref text, em integer not null)`,
];

/* ---------------------------------------------------------------- ajudantes */
const er = e => ({ ok: false, e });
class Pare extends Error { constructor(e) { super(e); this.e = e; } }
/* número inteiro que veio do jogo; vazio vira o padrão e lixo interrompe a chamada */
const int = (v, padrao) => {
  if (v == null || v === '') { if (padrao !== undefined) return padrao; throw new Pare('dados'); }
  const n = typeof v === 'number' ? v : typeof v === 'string' && /^-?\d{1,15}$/.test(v) ? +v : NaN;
  if (!Number.isSafeInteger(n)) throw new Pare('dados');
  return n;
};
const lim = (v, a, b) => Math.min(b, Math.max(a, v));
const txt = v => typeof v === 'string' ? v : '';
const chave = k => typeof k === 'string' && /^[a-z0-9_]{1,40}$/.test(k);
const obj = v => !!v && typeof v === 'object' && !Array.isArray(v);
const ler = (t, p) => { try { return JSON.parse(t); } catch (e) { return p; } };
const hex = b => [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, '0')).join('');
const sha = async t => hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(t)));
const LETRAS = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
const sorteia = n => [...crypto.getRandomValues(new Uint8Array(n))].map(x => LETRAS[x % 32]).join('');

/* nomes: letras, números e espaço, sem palavrão */
const FEIO = /(caralh|porra|buceta|xoxota|piroca|cuzao|viad|fdp|filhodaput|putaqu|arromb|estupr|pedof|nazis|hitler|macaco|travec|admin|suporte|refugioz)/;
const TROCA = { 0: 'o', 1: 'i', 3: 'e', 4: 'a', 5: 's', 7: 't', 8: 'b' };
function nomeOk(t, max) {
  const s = txt(t).replace(/\s+/g, ' ').trim();
  if (s.length < 3 || s.length > max || !/^[0-9A-Za-zÀ-ÖØ-öø-ÿ ._'-]+$/.test(s)) return null;
  const l = s.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[ ._'-]/g, '').replace(/[0134578]/g, c => TROCA[c]);
  return FEIO.test(l) ? null : s;
}

/* ================================================================ o mundo */
export class Mundo extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.ritmo = new Map();   // chamadas por minuto de cada jogador
    this.novas = new Map();   // contas e jogos novos por endereço no dia
    this.guarda = new Map();  // rankings guardados por alguns segundos
    ctx.blockConcurrencyWhile(async () => { for (const q of TABELAS) this.sql.exec(q); });
  }
  all(q, ...a) { return this.sql.exec(q, ...a).toArray(); }
  one(q, ...a) { return this.sql.exec(q, ...a).toArray()[0] || null; }
  jog(id) { return this.one('select * from jog where id=?', id); }
  porPub(id) { return typeof id === 'string' ? this.one('select * from jog where pub=? and ban=0', id) : null; }

  /* cada chamada acontece inteira ou não acontece */
  porta(p, h, ip) {
    try { return this.ctx.storage.transactionSync(() => this.faz(p, h, ip, Date.now())); }
    catch (e) { if (e instanceof Pare) return er(e.e); console.error(p && p.f, e && (e.stack || e)); return er('dados'); }
  }

  /* o que os outros podem ver de um jogador */
  cartao(j) {
    const u = j.un ? this.one('select id,nome,sig,emb,cor from un where id=?', j.un) : null;
    return { id: j.pub, nome: j.nome, abr: j.abr, hon: j.hon, pop: j.pop, forca: j.forca, vit: j.vit, der: j.der, prot: j.prot > Date.now() ? j.prot : 0, un: u, loja: !!this.one('select 1 as x from loja where jog=? limit 1', j.id) };
  }
  eu(j) {
    const l = j.un ? this.one('select id from un where id=? and lider=?', j.un, j.id) : null;
    return { ...this.cartao(j), rel: j.rel, adm: !!j.adm, fic: j.fic, own: ler(j.own, []), dvit: j.dvit, dder: j.dder,
      msgs: this.one('select count(*) as n from msg where jog=? and lida=0', j.id).n, lider: !!l, peds: l ? this.one('select count(*) as n from un_ped where un=?', l.id).n : 0 };
  }
  avisa(j, t, d, a) {
    this.all('insert into msg(jog,t,d,a,em) values(?,?,?,?,?)', j, t, JSON.stringify(d || {}), a ? JSON.stringify(a) : null, Date.now());
    this.all('delete from msg where id in(select id from msg where jog=? and (a is null or rec=1) order by id desc limit -1 offset 60)', j);
  }
  lojaDe(j) { const l = t => this.all('select id as i,k,n,p from loja where jog=? and t=? order by id', j, t); return { v: l('v'), c: l('c') }; }
  reliquias(j, q, m, r) {
    this.all('update jog set rel=rel+? where id=?', q, j);
    this.all('insert into lanc(jog,n,mot,ref,em) values(?,?,?,?,?)', j, q, m, r, Date.now());
  }

  /* fecha uma luta e acerta honras, saque e avisos */
  fecha(id, res, q) {
    const t = Date.now(), l = this.one('select * from luta where id=?', id); if (!l || l.fim) return null;
    const a = this.jog(l.atk), d = this.jog(l.def), e = 1 / (1 + 10 ** ((d.hon - a.hon) / 400));
    let xa, xd, f = 0;
    if (res === 'ganhou') { xa = Math.max(6, Math.round(40 * (1 - e))); xd = -Math.min(d.hon, Math.max(3, Math.round(16 * (1 - e)))); f = 1; }
    else if (res === 'fuga') { xa = -Math.min(a.hon, Math.max(2, Math.round(13 * e))); xd = Math.max(2, Math.round(8 * e)); f = q > 0 ? .35 : 0; }
    else { xa = -Math.min(a.hon, Math.max(4, Math.round(26 * e))); xd = Math.max(3, Math.round(16 * e)); }
    const s = {}, tinha = ler(l.saque, {}); if (f > 0) for (const k in tinha) { const v = Math.floor(tinha[k] * f); if (v > 0) s[k] = v; }
    const est = ler(d.est, {}); for (const k in s) if (est[k]) est[k] = Math.max(0, est[k] - s[k]);
    const g = res === 'ganhou' ? 1 : 0;
    this.all('update luta set fim=?,r=?,saque=?,ha=?,hd=?,da=?,dd=? where id=?', t, res, JSON.stringify(s), a.hon, d.hon, xa, xd, id);
    this.all('update jog set hon=hon+?,vit=vit+?,der=der+? where id=?', xa, g, 1 - g, a.id);
    this.all('update jog set hon=max(0,hon+?),dvit=dvit+?,dder=dder+?,prot=?,est=? where id=?', xd, 1 - g, g, g ? Math.max(d.prot, t + 8 * HORA) : d.prot, JSON.stringify(est), d.id);
    this.avisa(d.id, 'ataque', { de: this.cartao(a), r: res, hon: xd, perda: s }, null);
    return { ok: true, r: res, hon: xa, saque: s, total: a.hon + xa };
  }

  /* ranking guardado por 15 segundos, para muita gente poder olhar ao mesmo tempo */
  lista(k, f) { const t = Date.now(), g = this.guarda.get(k); if (g && t - g.t < 15000) return g.l; const l = f(); this.guarda.set(k, { t, l }); return l; }

  /* quantas vezes no intervalo; passou do limite, espera. No celular muita gente divide o mesmo endereço, então o teto por endereço é alto */
  passa(m, k, max, ms, t) {
    const g = m.get(k); if (g && t - g.t < ms) { if (g.n >= max) return false; g.n++; return true; }
    if (m.size > 5000) m.clear(); m.set(k, { t, n: 1 }); return true;
  }

  /* ---------------------------------------------------------------- jogo salvo */
  cofre(f, p, h, h0, ip, t) {
    const a = this.one('select rv,em,ap,ts,g,n,c,ant_em,ant_n,ant_c from cofre where dono=?', h);
    switch (f) {
      /* só o resumo: serve para saber qual jogo é o mais novo */
      case 'nuvem': return { ok: true, agora: t, rv: a ? a.rv : 0, em: a ? a.em : 0, ts: a ? a.ts : 0, meu: !!a && a.ap === h0, n: a ? a.n : 0, c: a ? a.c : 0, ant: a && a.ant_em ? { em: a.ant_em, n: a.ant_n, c: a.ant_c } : null };
      case 'guardar': {
        const s = txt(p.s), g = txt(p.g).slice(0, 24), ts = int(p.ts, 0), n = lim(int(p.n, 0), 0, 9999), c = lim(int(p.c, 0), 0, 9999); if (s.length > 300000 || !/^RZ[01]\.[0-9a-z]{1,8}\.[0-9a-z]{1,8}\.[\w!$]+$/.test(s)) return er('dados');
        if (!a) { if (ip && !this.passa(this.novas, 's' + ip, 400, DIA, t)) return er('calma'); this.all('insert into cofre(dono,s,rv,em,ap,ts,g,n,c) values(?,?,1,?,?,?,?,?,?)', h, s, t, h0, ts, g, n, c); return { ok: true, agora: t, rv: 1, em: t }; }
        /* outro celular salvou depois da última vez que este olhou: quem decide é a pessoa. Se foi este mesmo, a resposta só não chegou porque a página fechou */
        if (p.forca !== true && a.ap !== h0 && a.rv !== int(p.de, 0)) return { ok: false, e: 'novo', rv: a.rv, em: a.em, n: a.n, c: a.c };
        /* guarda a cópia anterior uma vez por dia, quando começa outro jogo ou quando a pessoa troca de propósito */
        if (p.forca === true || a.g !== g || !a.ant_em || t - a.ant_em > DIA) this.all('update cofre set ant=s,ant_em=em,ant_n=n,ant_c=c where dono=?', h);
        this.all('update cofre set s=?,rv=rv+1,em=?,ap=?,ts=?,g=?,n=?,c=? where dono=?', s, t, h0, ts, g, n, c, h); return { ok: true, agora: t, rv: a.rv + 1, em: t };
      }
      case 'pegar': {
        if (!a) return er('vazio'); if (p.ant === true) { const b = this.one('select ant as s,ant_em as em from cofre where dono=?', h); return b.s ? { ok: true, s: b.s, em: b.em, rv: a.rv } : er('vazio'); }
        return { ok: true, s: this.one('select s from cofre where dono=?', h).s, rv: a.rv, em: a.em };
      }
      /* código curto para continuar em outro celular; o anterior deixa de valer */
      case 'resgate': { if (!a) return er('vazio'); this.all('delete from resgate where dono=?', h); this.all('insert into resgate(cod,dono,em) values(?,?,?)', p.ch, h, t); return { ok: true, cod: p.cod }; }
      case 'trazer': {
        if (!this.passa(this.novas, 't' + ip, 200, HORA, t)) return er('calma');
        const r = this.one('select dono from resgate where cod=?', p.ch), b = r && this.one('select s,rv,em,n,c from cofre where dono=?', r.dono); if (!b) return er('codigo');
        if (p.usar === true) { this.all('delete from chave where h=?', h0); if (r.dono !== h0) this.all('insert into chave(h,dono,em) values(?,?,?)', h0, r.dono, t); return { ok: true, agora: t, rv: b.rv, em: b.em }; }
        return { ok: true, ...b, agora: t };
      }
    }
    return null;
  }

  faz(p, h0, ip, t) {
    const f = p.f, dv = this.one('select dono from chave where h=?', h0), h = dv ? dv.dono : h0;
    if (!this.passa(this.ritmo, h0, 180, 60000, t)) return er('calma');
    const cf = this.cofre(f, p, h, h0, ip, t); if (cf) return cf;
    let j = this.one('select * from jog where tk=?', h);
    /* ---------------------------------------------------------- conta nova */
    if (!j) {
      if (f !== 'entrar') return er('conta');
      if (p.nome == null) return { ok: true, novo: true };
      const n = nomeOk(p.nome, 14), a = nomeOk(p.abr, 20); if (!n || !a) return er('nome');
      if (this.one('select 1 as x from jog where nomel=?', n.toLowerCase())) return er('nome_usado');
      if (ip && !this.passa(this.novas, ip, 150, DIA, t)) return er('calma');
      let pub; do pub = sorteia(8); while (this.one('select 1 as x from jog where pub=?', pub));
      this.all('insert into jog(pub,tk,nome,nomel,abr,prot,visto,criado) values(?,?,?,?,?,?,?,?)', pub, h, n, n.toLowerCase(), a, t + DIA, t, t);
      return { ok: true, eu: this.eu(this.one('select * from jog where tk=?', h)), agora: t, criou: true };
    }
    if (j.ban) return er('ban');
    if (t - j.visto > 120000) this.all('update jog set visto=? where id=?', t, j.id);
    const de = () => this.jog(j.id), euOk = x => ({ ok: true, eu: this.eu(de()), agora: t, ...x });
    /* luta abandonada conta como derrota */
    if (f === 'entrar' || f === 'atacar') { const l = this.all('select id from luta where atk=? and fim is null and em<?', j.id, t - 30 * 60000); for (const x of l) this.fecha(x.id, 'perdeu', 0); if (l.length) j = de(); }

    switch (f) {
      case 'entrar': {
        if (p.nome != null) {
          const n = nomeOk(p.nome, 14), a = nomeOk(p.abr, 20); if (!n || !a) return er('nome');
          if (this.one('select 1 as x from jog where nomel=? and id<>?', n.toLowerCase(), j.id)) return er('nome_usado');
          this.all('update jog set nome=?,nomel=?,abr=? where id=?', n, n.toLowerCase(), a, j.id);
        }
        return euOk();
      }
      case 'base': {
        if (!obj(p.snap) || !obj(p.est)) return er('dados');
        const e = {}; for (const k of Object.keys(p.est).slice(0, 60)) { const v = p.est[k]; if (chave(k) && /^\d{1,7}$/.test(String(v))) e[k] = +v; }
        this.all('insert into base(jog,snap) values(?,?) on conflict(jog) do update set snap=excluded.snap', j.id, JSON.stringify(p.snap));
        this.all('update jog set tem=1,est=?,pop=?,forca=?,fic=?,snap_em=?,visto=? where id=?', JSON.stringify(e), lim(int(p.pop, 0), 0, 500), lim(int(p.forca, 0), 0, 1e6), lim(int(p.fic, 0), 0, MUITO), t, t, j.id);
        return { ok: true };
      }
      case 'procurar': case 'ver': {
        let o = null;
        if (f === 'ver') o = this.porPub(p.id);
        else {
          const v = JSON.stringify((Array.isArray(p.vistos) ? p.vistos : []).filter(x => typeof x === 'string').slice(-400)), mx = (this.one('select max(id) as m from jog') || {}).m || 1, r = 1 + Math.floor(Math.random() * mx);
          const q = c => this.one(`select * from jog where id${c}? and id<>? and ban=0 and tem=1 and (un is null or un<>?) and pub not in(select value from json_each(?)) order by id limit 1`, r, j.id, j.un || 0, v);
          o = q('>=') || q('<');
        }
        const b = o && this.one('select snap from base where jog=?', o.id);
        return b ? { ok: true, j: this.cartao(o), snap: ler(b.snap, null), agora: t } : { ok: true, fim: true };
      }
      case 'atacar': {
        const o = this.porPub(p.id); if (!o || o.id === j.id || !o.tem) return er('sumiu');
        if (o.prot > t) return er('protegido'); if (o.un && o.un === j.un) return er('aliado');
        if (this.one('select 1 as x from luta where atk=? and fim is null', j.id)) return er('ocupado');
        if (this.one('select 1 as x from luta where def=? and fim is null and em>?', o.id, t - 30 * 60000)) return er('ocupado');
        if (this.one('select 1 as x from luta where atk=? and def=? and em>?', j.id, o.id, t - 3 * HORA)) return er('recente');
        const s = {}, e = ler(o.est, {}); for (const [k] of Object.keys(e).filter(k => k !== 'ficha').map(k => [k, Math.random()]).sort((a, b) => a[1] - b[1]).slice(0, 7)) { const q = Math.min(40, Math.floor(e[k] * .12)); if (q > 0) s[k] = q; }
        const q = Math.min(40, Math.floor(o.fic * .05)); if (q > 0) s.ficha = q;
        const l = this.one('insert into luta(atk,def,saque,em) values(?,?,?,?) returning id', j.id, o.id, JSON.stringify(s), t);
        return { ok: true, luta: l.id, saque: s };
      }
      case 'fim': {
        const l = this.one('select * from luta where id=? and atk=? and fim is null', int(p.luta), j.id); if (!l) return er('luta');
        let r = p.r; if (r !== 'ganhou' && r !== 'perdeu' && r !== 'fuga') return er('dados');
        if (r === 'ganhou' && l.em > t - 12000) r = 'fuga';
        return this.fecha(l.id, r, int(p.q, 0));
      }

      /* ------------------------------------------------ loja do jogador */
      case 'loja': {
        if (p.id == null) return { ok: true, loja: this.lojaDe(j.id) };
        const o = this.porPub(p.id); return o ? { ok: true, j: this.cartao(o), loja: this.lojaDe(o.id) } : er('sumiu');
      }
      case 'loja_por': {
        const n = int(p.n), q = int(p.p); if (p.t !== 'v' && p.t !== 'c' || !chave(p.k) || p.k === 'ficha' || n < 1 || n > 9999 || q < 1 || q > 99999 || n * q > MUITO) return er('dados');
        if (this.one('select count(*) as n from loja where jog=? and t=?', j.id, p.t).n >= 10) return er('cheia');
        this.all('insert into loja(jog,t,k,n,p,criado) values(?,?,?,?,?,?)', j.id, p.t, p.k, n, q, t); return { ok: true, loja: this.lojaDe(j.id) };
      }
      case 'loja_tirar': {
        const l = this.one('delete from loja where id=? and jog=? returning *', int(p.i), j.id); if (!l) return er('sumiu');
        return { ok: true, volta: l.t === 'v' ? { [l.k]: l.n } : { ficha: l.n * l.p }, loja: this.lojaDe(j.id) };
      }
      case 'comprar': case 'vender': {
        const o = this.porPub(p.id), n = int(p.n); if (!o || o.id === j.id || n < 1) return er('sumiu');
        const l = this.one('select * from loja where id=? and jog=? and t=?', int(p.i), o.id, f === 'comprar' ? 'v' : 'c'); if (!l) return er('acabou');
        if (l.n < n) return er('menos'); if (l.p !== int(p.p, l.p)) return er('preco');
        if (l.n === n) this.all('delete from loja where id=?', l.id); else this.all('update loja set n=n-? where id=?', n, l.id);
        const d = { de: this.cartao(j), k: l.k, n, p: l.p }; let r;
        if (f === 'comprar') { this.avisa(o.id, 'venda', d, { ficha: n * l.p }); r = { [l.k]: n }; } else { this.avisa(o.id, 'compra', d, { [l.k]: n }); r = { ficha: n * l.p }; }
        return { ok: true, recebe: r, loja: this.lojaDe(o.id) };
      }

      /* ------------------------------------------------ mensagens */
      case 'msgs': {
        const l = this.all('select * from msg where jog=? order by id desc limit 60', j.id).map(g => ({ i: g.id, t: g.t, d: ler(g.d, {}), a: g.a ? ler(g.a, null) : null, lida: !!g.lida, rec: !!g.rec, em: g.em }));
        this.all('update msg set lida=1 where jog=? and lida=0', j.id); return { ok: true, msgs: l, agora: t };
      }
      case 'receber': {
        const l = p.todos === true || p.todos === 'true' ? this.all('update msg set rec=1,lida=1 where jog=? and rec=0 and a is not null returning a', j.id) : this.all('update msg set rec=1,lida=1 where jog=? and rec=0 and a is not null and id=? returning a', j.id, int(p.i));
        const r = {}; for (const m of l) { const a = ler(m.a, {}); for (const k in a) r[k] = (r[k] || 0) + a[k]; } return { ok: true, recebe: r };
      }

      /* ------------------------------------------------ ranking */
      case 'rank': {
        if (p.t === 'un') return { ok: true, l: this.lista('un', () => this.all('select u.id,u.nome,u.sig,u.emb,u.cor,count(*) as n,sum(g.hon) as v from un u join jog g on g.un=u.id and g.ban=0 group by u.id order by v desc,u.id limit 50')) };
        const c = p.t === 'fic' ? 'fic' : 'hon';
        return { ok: true, pos: this.one(`select count(*)+1 as n from jog where ban=0 and ${c}>?`, j[c]).n, v: j[c], l: this.lista(c, () => this.all(`select * from jog where ban=0 order by ${c} desc,id limit 50`).map(g => ({ ...this.cartao(g), v: g[c] }))) };
      }

      /* ------------------------------------------------ proteção: fichas saem do estoque do jogador, relíquias saem daqui */
      case 'proteger': {
        const n = int(p.h); if (n !== 4 && n !== 8 && n !== 24) return er('dados'); if (j.prot > t + 48 * HORA) return er('limite');
        if (p.m === 'r') { const q = { 4: 15, 8: 25, 24: 60 }[n]; if (j.rel < q) return er('saldo'); this.reliquias(j.id, -q, 'protecao', n + 'h'); }
        this.all('update jog set prot=? where id=?', Math.max(j.prot, t) + n * HORA, j.id); return euOk();
      }

      /* ------------------------------------------------ vitrine das relíquias */
      case 'vitrine': return euOk({
        l: this.all('select * from vit where (ativo=1 and (ate is null or ate>?)) or ?=1 order by novo desc,id desc', t, j.adm).map(v => ({ i: v.id, t: v.t, k: v.k, p: v.p, novo: !!v.novo, ate: v.ate || 0, ativo: !!v.ativo })),
        pac: this.all('select id as i,n,preco,link from pac where ativo=1 order by n'),
      });
      case 'vit_comprar': {
        const v = this.one('select * from vit where id=? and ativo=1 and (ate is null or ate>?)', int(p.i), t); if (!v) return er('acabou');
        const s = v.t + ':' + v.k, own = ler(j.own, []); if (own.includes(s)) return er('tem'); if (j.rel < v.p) return er('saldo');
        this.reliquias(j.id, -v.p, 'vitrine', s); own.push(s); this.all('update jog set own=? where id=?', JSON.stringify(own), j.id); return euOk({ item: s });
      }
      case 'codigo': {
        const s = txt(p.c).replace(/[^A-Za-z0-9]/g, '').toUpperCase().slice(0, 40);
        /* o código do dono passa o cargo para a conta que o usar: se ele trocar de celular, é só usar de novo */
        if (p.ch === DONO) { this.all('update jog set adm=0 where adm=1'); this.all('update jog set adm=1 where id=?', j.id); return euOk({ adm: true }); }
        const c = this.one('select * from cod where cod=?', s); if (!c || c.usados >= c.usos || this.one('select 1 as x from cod_uso where cod=? and jog=?', s, j.id)) return er('codigo');
        this.all('insert into cod_uso(cod,jog,em) values(?,?,?)', s, j.id, t); this.all('update cod set usados=usados+1 where cod=?', s); this.reliquias(j.id, c.n, 'codigo', s); return euOk({ n: c.n });
      }

      /* ------------------------------------------------ união de comunidades */
      case 'un_criar': {
        if (j.un) return er('ja_tem'); const n = nomeOk(p.nome, 18), s = txt(p.sig).toUpperCase(); if (!n || !/^[A-Z0-9]{2,4}$/.test(s)) return er('nome');
        if (this.one('select 1 as x from un where nomel=? or sig=?', n.toLowerCase(), s)) return er('nome_usado');
        const u = this.one('insert into un(nome,nomel,sig,emb,cor,aberta,lider,criado) values(?,?,?,?,?,?,?,?) returning id', n, n.toLowerCase(), s, lim(int(p.emb, 0), 0, 20), lim(int(p.cor, 0), 0, 20), p.aberta === false ? 0 : 1, j.id, t);
        this.all('delete from un_ped where jog=?', j.id); this.all('update jog set un=? where id=?', u.id, j.id); return euOk();
      }
      case 'un_lista': {
        const q = txt(p.q).replace(/[%_]/g, '').slice(0, 30).toLowerCase();
        return { ok: true, l: this.all(`select u.id,u.nome,u.sig,u.emb,u.cor,u.aberta,count(g.id) as n,coalesce(sum(g.hon),0) as hon,exists(select 1 from un_ped q where q.un=u.id and q.jog=?) as ped from un u join jog g on g.un=u.id where ?='' or u.nomel like '%'||?||'%' or u.sig=? group by u.id order by hon desc limit 40`, j.id, q, q, q.toUpperCase()).map(u => ({ ...u, aberta: !!u.aberta, ped: !!u.ped })) };
      }
      case 'un_entrar': {
        if (j.un) return er('ja_tem'); const u = this.one('select * from un where id=?', int(p.id)); if (!u) return er('sumiu');
        if (this.one('select count(*) as n from jog where un=?', u.id).n >= 20) return er('cheia');
        if (u.aberta) { this.all('update jog set un=? where id=?', u.id, j.id); this.all('delete from un_ped where jog=?', j.id); this.all("insert into un_mur(un,jog,t,em) values(?,?,'entrou',?)", u.id, j.id, t); return euOk(); }
        if (!this.one('select 1 as x from un_ped where un=? and jog=?', u.id, j.id)) { this.all('insert into un_ped(un,jog,em) values(?,?,?)', u.id, j.id, t); this.avisa(u.lider, 'pedido', { de: this.cartao(j) }, null); }
        return euOk({ pediu: true });
      }
      case 'un_ver': {
        if (!j.un) return { ok: true, un: null }; const u = this.one('select * from un where id=?', j.un); if (!u) return { ok: true, un: null }; const sou = u.lider === j.id;
        return { ok: true, agora: t, un: { id: u.id, nome: u.nome, sig: u.sig, emb: u.emb, cor: u.cor, aberta: !!u.aberta, sou,
          m: this.all('select * from jog where un=? order by hon desc', u.id).map(g => ({ ...this.cartao(g), lider: g.id === u.lider, eu: g.id === j.id, visto: g.visto })),
          ped: sou ? this.all('select g.* from un_ped q join jog g on g.id=q.jog where q.un=? order by q.em', u.id).map(g => this.cartao(g)) : [],
          mur: this.all('select w.id as i,w.t,w.d,w.em,g.pub as de,g.nome from un_mur w join jog g on g.id=w.jog where w.un=? order by w.id desc limit 40', u.id).map(w => ({ ...w, d: ler(w.d, {}) })) } };
      }
      case 'un_aceitar': case 'un_recusar': case 'un_tirar': {
        const u = this.one('select * from un where lider=?', j.id); if (!u) return er('lider'); const o = this.porPub(p.id); if (!o || o.id === j.id) return er('sumiu');
        if (f === 'un_tirar') { if (o.un === u.id) { this.all('update jog set un=null where id=?', o.id); this.avisa(o.id, 'saiu', { un: u.nome }, null); } return { ok: true }; }
        const q = this.one('delete from un_ped where un=? and jog=? returning jog', u.id, o.id);
        if (q && f === 'un_aceitar') {
          if (o.un || this.one('select count(*) as n from jog where un=?', u.id).n >= 20) return er('cheia');
          this.all('update jog set un=? where id=?', u.id, o.id); this.all('delete from un_ped where jog=?', o.id); this.all("insert into un_mur(un,jog,t,em) values(?,?,'entrou',?)", u.id, o.id, t); this.avisa(o.id, 'aceito', { un: u.nome }, null);
        }
        return { ok: true };
      }
      case 'un_sair': {
        const u = j.un ? this.one('select * from un where id=?', j.un) : null; if (!u) return er('sumiu'); this.all('update jog set un=null where id=?', j.id);
        if (u.lider === j.id) { const n = this.one('select id from jog where un=? order by hon desc limit 1', u.id); if (n) this.all('update un set lider=? where id=?', n.id, u.id); else for (const q of ['delete from un where id=?', 'delete from un_mur where un=?', 'delete from un_ped where un=?']) this.all(q, u.id); }
        return euOk();
      }
      case 'un_porta': this.all('update un set aberta=? where lider=?', p.aberta === false ? 0 : 1, j.id); return { ok: true };
      case 'un_mural': {
        if (!j.un) return er('sumiu'); if (this.one('select count(*) as n from un_mur where jog=? and em>?', j.id, t - 60000).n >= 6) return er('calma');
        const n = int(p.n); let d;
        if (p.t === 'frase') { if (n < 0 || n > 40) return er('dados'); d = { n }; }
        else if (p.t === 'pedido') { if (!chave(p.k) || n < 1 || n > 999) return er('dados'); d = { k: p.k, n, f: 0 }; this.all("delete from un_mur where id in(select id from un_mur where jog=? and t='pedido' order by id desc limit -1 offset 2)", j.id); }
        else return er('dados');
        this.all('insert into un_mur(un,jog,t,d,em) values(?,?,?,?,?)', j.un, j.id, p.t, JSON.stringify(d), t);
        this.all('delete from un_mur where id in(select id from un_mur where un=? order by id desc limit -1 offset 80)', j.un); return { ok: true };
      }
      case 'un_dar': {
        const n = int(p.n); let o = null; if (!j.un || n < 1 || n > 9999 || !chave(p.k)) return er('dados');
        if (p.i != null) {
          const w = this.one("select * from un_mur where id=? and un=? and t='pedido'", int(p.i), j.un), d = w && ler(w.d, {}); if (!w || d.k !== p.k || d.n - d.f < n) return er('acabou');
          o = this.jog(w.jog); if (!o || o.id === j.id) return er('sumiu'); if (this.cheio(o.id)) return er('cheia'); d.f += n; this.all('update un_mur set d=? where id=?', JSON.stringify(d), w.id);
        } else { o = this.porPub(p.id); if (!o || o.un !== j.un || o.id === j.id) return er('sumiu'); if (this.cheio(o.id)) return er('cheia'); }
        this.avisa(o.id, 'presente', { de: this.cartao(j), k: p.k, n }, { [p.k]: n }); return { ok: true };
      }
    }
    if (f.startsWith('adm_')) return j.adm ? this.admin(f, p, j, t) : er('adm');
    return er('funcao');
  }
  /* caixa de presentes com teto, para ninguém encher a dos outros */
  cheio(id) { return this.one('select count(*) as n from msg where jog=? and rec=0 and a is not null', id).n >= 200; }

  /* ---------------------------------------------------------------- administrador */
  admin(f, p, j, t) {
    switch (f) {
      case 'adm_item': {
        const n = int(p.p), k = txt(p.k); if (!['arma', 'pers', 'tema'].includes(p.t) || !/^[a-z0-9_@]{1,60}$/.test(k) || n < 1 || n > 999999) return er('dados');
        const d = int(p.dias, 0), ate = d > 0 ? t + d * DIA : null, novo = p.novo === true ? 1 : 0;
        if (p.i == null) this.all('insert into vit(t,k,p,novo,ate,criado) values(?,?,?,?,?,?)', p.t, k, n, novo, ate, t); else this.all('update vit set t=?,k=?,p=?,novo=?,ate=? where id=?', p.t, k, n, novo, ate, int(p.i));
        break;
      }
      case 'adm_liga': this.all('update vit set ativo=? where id=?', p.v === false ? 0 : 1, int(p.i)); break;
      case 'adm_tira': this.all('delete from vit where id=?', int(p.i)); break;
      case 'adm_pac': {
        const n = int(p.n), s = txt(p.preco).trim(), l = txt(p.link); if (n < 1 || n > 1e6 || s.length < 1 || s.length > 16 || l && (l.length > 300 || !/^https:\/\/[^\s"<>]+$/.test(l))) return er('dados');
        this.all('insert into pac(n,preco,link) values(?,?,?)', n, s, l || null); break;
      }
      case 'adm_pac_tira': this.all('delete from pac where id=?', int(p.i)); break;
      case 'adm_cod': {
        const n = int(p.n), q = lim(int(p.q, 1), 1, 50), l = []; if (n < 1 || n > 1e6) return er('dados');
        for (let i = 0; i < q; i++) { const c = sorteia(12); this.all('insert into cod(cod,n,por,criado) values(?,?,?,?)', c, n, j.id, t + i); l.push(c); } return { ok: true, cods: l, n };
      }
      case 'adm_credita': {
        const o = this.one('select * from jog where pub=? or nomel=?', txt(p.id).toUpperCase(), txt(p.id).toLowerCase()), n = int(p.n); if (!o) return er('sumiu'); if (n < 1 || n > 1e6) return er('dados');
        this.reliquias(o.id, n, 'admin', j.pub); this.avisa(o.id, 'reliquia', { n }, null); return { ok: true, nome: o.nome, rel: o.rel + n };
      }
      case 'adm_ban': this.all('update jog set ban=? where pub=? and adm=0', p.v === false ? 0 : 1, txt(p.id).toUpperCase()); this.guarda.clear(); break;
      case 'adm_nome': { const o = this.one('select * from jog where pub=?', txt(p.id).toUpperCase()); if (!o) return er('sumiu'); const n = 'Jogador ' + o.pub.slice(0, 5); this.all('update jog set nome=?,nomel=?,abr=? where id=?', n, n.toLowerCase(), 'Refúgio ' + o.pub.slice(0, 5), o.id); this.guarda.clear(); break; }
      case 'adm_ver': return { ok: true, jog: this.one('select count(*) as n from jog').n, hoje: this.one('select count(*) as n from jog where visto>?', t - DIA).n, cods: this.all('select cod as c,n,usados>=usos as u from cod order by criado desc limit 30').map(c => ({ ...c, u: !!c.u })) };
      default: return er('funcao');
    }
    return { ok: true };
  }
}

/* ================================================================ entrada */
const manda = o => new Response(JSON.stringify(o), { headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });
export default {
  async fetch(req, env) {
    const u = new URL(req.url);
    if (u.pathname !== '/api') return env.ASSETS ? env.ASSETS.fetch(req) : new Response('Não encontrado', { status: 404 });
    if (req.method !== 'POST' || !(req.headers.get('content-type') || '').includes('application/json')) return new Response('Aqui só entra o jogo.', { status: 405 });
    if (+(req.headers.get('content-length') || 0) > TAM) return manda(er('grande'));
    const t = await req.text(); if (t.length > TAM) return manda(er('grande'));
    const p = (ler(t, null) || {}).p; if (!obj(p) || typeof p.f !== 'string' || p.f.length > 30) return manda(er('dados'));
    /* o relógio do mundo: a mesma hora para todos */
    if (p.f === 'hora') return manda({ ok: true, agora: Date.now() });
    if (typeof p.tk !== 'string' || p.tk.length < 32 || p.tk.length > 128) return manda(er('conta'));
    const h = await sha(p.tk); delete p.tk; delete p.ch; delete p.cod;
    if (p.f === 'resgate') { const c = sorteia(12); p.cod = c.match(/.{4}/g).join('-'); p.ch = await sha(c); }
    else if (p.f === 'codigo' || p.f === 'trazer') p.ch = await sha(txt(p.c).replace(/[^A-Za-z0-9]/g, '').toUpperCase());
    return manda(await env.MUNDO.get(env.MUNDO.idFromName('mundo')).porta(p, h, req.headers.get('cf-connecting-ip') || ''));
  },
};
