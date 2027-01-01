/* ============================================================
   ROSELLE — Worker du site de vente (V2.24, limites et frais V2.29)

   Rôle : recevoir les commandes du site (POST /api/commande) et les
   enregistrer dans Firestore EN UNE SEULE OPÉRATION (transaction) :
     1. on relit le stock disponible de chaque article (publicCatalog) ;
     2. s'il en reste assez, on crée le colis ET on retire les pièces
        du stock affiché sur le site ;
     3. sinon on refuse avec la liste des articles épuisés.
   Deux clientes qui cliquent à la même seconde ne peuvent donc plus
   dépasser la limite, même la nuit quand le Stock est fermé.

   Toutes les autres adresses (pages, images, vidéo) ne passent pas par
   ce code : Cloudflare les sert directement depuis le dossier public/
   (voir "run_worker_first" dans wrangler.jsonc).

   V5.7 : le site n'utilise plus reCAPTCHA. Il lit toujours le stock en
   direct dans Firestore (lecture publique), mais il n'y ÉCRIT plus rien :
   commandes (/api/commande, protégées par Turnstile) et statistiques
   (/api/stats) passent toutes par ce Worker. /api/config donne la clé
   publique Turnstile.

   Clés secrètes, rangées dans Cloudflare (jamais dans ce code) :
     - FIREBASE_SA      : « clé de service » Firebase (fichier JSON) ;
     - TURNSTILE_SECRET : clé secrète Turnstile (sans elle, pas de contrôle) ;
     - TURNSTILE_SITE_KEY : clé publique Turnstile (donnée à la page) ;
     - CHATBOT_SECRET   : clé du robot de messages (V12.9, /api/orders-from-chatbot).
     - V13.0, robot des messages (src/robot.js, éteint sans elles) :
       META_APP_SECRET, META_PAGE_TOKEN, META_VERIFY_TOKEN, ANTHROPIC_API_KEY.
   ============================================================ */

import { WorkerEntrypoint } from 'cloudflare:workers';
import { traiterWebhookMeta, equipeEnvoyer, equipeVu, equipeRendre } from './robot.js';
import { repondreAuxCommentaires } from './commentaires.js';

/* ---------- V14.9 : porte INTERNE pour le Stock (équipe qui répond) ----------
   Le Worker « rosellestock » l'appelle par une liaison de service
   (wrangler.jsonc du Stock : services > SITE > entrypoint « RobotEquipe »).
   Elle n'a AUCUNE adresse sur Internet : personne d'autre ne peut l'appeler.
   Le Stock vérifie lui-même que la personne est admin ou chef avant. */
export class RobotEquipe extends WorkerEntrypoint {
  // d = { canal, idCliente, texte, media? } → message (ou photo / vidéo, V15.1) envoyé au nom de la page Roselle
  async envoyer(d) { return equipeEnvoyer(this.env, d); }
  // d = { idCliente } → la cliente voit « Vu »
  async vu(d) { return equipeVu(this.env, d); }
  // d = { canal, idCliente } → le robot reprend la conversation
  async rendre(d) { return equipeRendre(this.env, d); }
}

const PROJET = 'roselle-stock';
const BASE = `https://firestore.googleapis.com/v1/projects/${PROJET}/databases/(default)/documents`;
const NOM_DOC = (chemin) => `projects/${PROJET}/databases/(default)/documents/${chemin}`;

// Limites de bon sens, pour refuser les envois trafiqués ou démesurés.
const MAX_LIGNES = 30;
const MAX_QTE_PAR_LIGNE = 20;
const MAX_TEXTE = 500;
// V6.8 : 8 essais au lieu de 5, pour tenir le pic quand beaucoup de
// clientes commandent le même article à la même seconde.
// V8.5 : jusqu'à 40 essais, dans la limite de 20 secondes par commande
// (voir enregistrerAvecTransaction).
const ESSAIS_TRANSACTION = 40;
const DUREE_MAX_COMMANDE_MS = 20000;
// V2.29 : frais de livraison si la page Apparence n'en indique pas (comme le site).
const FRAIS_PAR_DEFAUT = 8;

export default {
  // V16.4 : toutes les 5 minutes, réponse sous les nouveaux commentaires (src/commentaires.js).
  // Éteint tant que COMMENTAIRES_AUTO n'est pas réglé dans Cloudflare.
  async scheduled(evenement, env, ctx) {
    await repondreAuxCommentaires(env).catch(e => console.error('Commentaires : erreur', e && e.message));
  },
  async fetch(requete, env, ctx) {
    const url = new URL(requete.url);
    // V6.3 : photos des articles, servies depuis la mémoire de Cloudflare
    if (url.pathname.startsWith('/img/')) return servirPhoto(requete, url, env, ctx);
    // V10.2 : vidéo d'accueil envoyée depuis le Stock, servie depuis la mémoire de Cloudflare
    if (url.pathname.startsWith('/vid/')) return servirVideo(requete, url, env, ctx);
    if (url.pathname === '/api/commande') {
      if (requete.method !== 'POST') return json({ ok: false, erreur: 'methode' }, 405);
      return traiterCommande(requete, env, ctx);
    }
    // V12.9 : commande créée par un robot de messages (clé secrète CHATBOT_SECRET)
    if (url.pathname === '/api/orders-from-chatbot') {
      if (requete.method !== 'POST') return json({ ok: false, erreur: 'methode' }, 405);
      return traiterCommandeChatbot(requete, env, ctx);
    }
    // V13.0 : robot des messages Instagram / Facebook (adresse donnée à Meta)
    if (url.pathname === '/api/meta/webhook') {
      return traiterWebhookMeta(requete, env, ctx, {
        lireCatalogue: () => lireCatalogueRobot(env),
        photoReference: (lien) => photoPourRobot(lien, env, ctx),
        commandeDepuisChatbot,
        creerCommandeChatbot
      });
    }
    // V8.4 : test de charge, effacement des fausses commandes (clé secrète obligatoire).
    if (url.pathname === '/api/test-charge/nettoyer') {
      if (requete.method !== 'POST') return json({ ok: false, erreur: 'methode' }, 405);
      return nettoyerTestCharge(requete, env);
    }
    // V5.7 : statistiques de visite (le site n'écrit plus directement dans Firestore).
    if (url.pathname === '/api/stats') {
      if (requete.method !== 'POST') return json({ ok: false, erreur: 'methode' }, 405);
      return traiterStats(requete, env);
    }
    // V5.7 : réglages publics utiles au site (clé PUBLIQUE Turnstile).
    if (url.pathname === '/api/config') {
      return json({ ok: true, turnstile: env.TURNSTILE_SITE_KEY || null });
    }
    // V9.9 : recadrage de l'image d'accueil, pour l'affichage immédiat (1re visite).
    if (url.pathname === '/api/accueil') return servirAccueil(url, ctx);
    // Toute autre adresse : le site lui-même (sécurité si la config change).
    if (env.ASSETS) return env.ASSETS.fetch(requete);
    return new Response('Introuvable', { status: 404 });
  }
};

/* ---------- Réception et vérification de la commande ---------- */
async function traiterCommande(requete, env, ctx) {
  if (!env.FIREBASE_SA) return json({ ok: false, erreur: 'non-configure' }, 503);

  // V2.29 : limite anti-robots, par connexion (adresse IP). Beaucoup de
  // clientes peuvent partager la même adresse chez un opérateur mobile :
  // la limite reste donc large (voir "ratelimits" dans wrangler.jsonc).
  // Sans la limite (configuration absente), on continue comme avant.
  // V8.4 : test de charge. Seulement si la clé secrète TEST_CHARGE_CLE est
  // installée dans Cloudflare ET envoyée par la page de test. Dans ce cas :
  // pas de limite par connexion ni Turnstile (200 commandes partent du même
  // téléphone), MAIS la commande ne peut toucher qu'un article dont le nom
  // commence par « TEST-CHARGE », et le colis s'appelle « TEST CHARGE ».
  // Sans la clé (cas normal), rien ne change pour les vraies clientes.
  const modeTest = await cleTestValable(requete, env);
  if (env.LIMITE_COMMANDES && !modeTest) {
    const ip = requete.headers.get('CF-Connecting-IP') || 'inconnue';
    const { success } = await env.LIMITE_COMMANDES.limit({ key: 'ip:' + ip });
    if (!success) return json({ ok: false, erreur: 'trop-de-commandes' }, 429);
  }

  let corps;
  try {
    corps = await requete.json();
  } catch (e) {
    return json({ ok: false, erreur: 'invalide' }, 400);
  }
  const commande = verifierCommande(corps);
  if (!commande) return json({ ok: false, erreur: 'invalide' }, 400);
  if (modeTest) {
    commande.clientName = NOM_CLIENT_TEST;
    commande.seulementArticleTest = true;
  }

  // V2.29 : même numéro de téléphone = au plus quelques commandes par minute.
  // V6.8 : 1 par minute (wrangler.jsonc). On ne refuse pas tout de suite :
  // si c'est la MÊME commande renvoyée (réseau coupé chez la cliente après
  // l'enregistrement), on lui répond « c'est bon » plus bas, sans doublon.
  let telephoneTropRapide = false;
  if (env.LIMITE_TELEPHONE && !modeTest) {
    const { success } = await env.LIMITE_TELEPHONE.limit({ key: 'tel:' + commande.phone });
    if (!success) telephoneTropRapide = true;
  }

  // V5.7 : Turnstile (anti-robot gratuit de Cloudflare). Tant que la clé
  // secrète TURNSTILE_SECRET n'est pas installée, on ne vérifie pas.
  if (env.TURNSTILE_SECRET && !modeTest) {
    const humain = await verifierTurnstile(corps.turnstile, env.TURNSTILE_SECRET, requete.headers.get('CF-Connecting-IP'));
    if (!humain) return json({ ok: false, erreur: 'turnstile' }, 403);
  }

  let compte;
  try {
    compte = JSON.parse(env.FIREBASE_SA);
  } catch (e) {
    console.error('FIREBASE_SA illisible');
    return json({ ok: false, erreur: 'non-configure' }, 503);
  }

  // Si la clé est refusée par Google (supprimée, désactivée, mauvais rôle),
  // on répond 503 : le site enregistre alors la commande comme avant,
  // au lieu de bloquer les ventes.
  let jeton;
  try {
    jeton = await jetonGoogle(compte);
  } catch (e) {
    console.error('Clé Google refusée :', e && e.message);
    return json({ ok: false, erreur: 'non-configure' }, 503);
  }

  // V6.8 : limite du téléphone dépassée. Si cette commande (même référence)
  // est déjà enregistrée, c'est un renvoi : on répond « c'est bon ».
  // Sinon, on demande d'attendre une minute.
  if (telephoneTropRapide) {
    const deja = await colisExiste(jeton, commande.ref).catch(() => false);
    if (deja) return json({ ok: true, ref: commande.ref, dejaEnregistree: true });
    return json({ ok: false, erreur: 'trop-de-commandes-telephone' }, 429);
  }
  try {
    const resultat = await enregistrerAvecTransaction(jeton, commande);
    if (!resultat.ok) return json(resultat, 409);
    // V12.6 : notification « Nouvelle commande » sur l'appli Stock.
    // Envoyée APRÈS la réponse à la cliente (waitUntil) : elle ne ralentit
    // jamais la commande, et une panne des notifications ne la bloque pas.
    if (!resultat.dejaEnregistree && !commande.seulementArticleTest) {
      ctx.waitUntil(prevenirStock(env, commande, resultat.articles).catch(e => console.log('Notification commande :', e && e.message)));
    }
    return json({ ok: true, ref: commande.ref });
  } catch (e) {
    console.error('Erreur commande :', e && e.message);
    // Droits insuffisants sur Firestore (401/403) : même repli que sans clé.
    if (e && (e.code === 401 || e.code === 403)) return json({ ok: false, erreur: 'non-configure' }, 503);
    return json({ ok: false, erreur: 'serveur' }, 500);
  }
}

// Même format que celui exigé par les règles Firestore pour un colis du site,
// avec en plus des limites de taille. Renvoie la commande propre, ou null.
function verifierCommande(c) {
  if (!c || typeof c !== 'object') return null;
  const texte = (v, obligatoire) => {
    if (typeof v !== 'string') return null;
    const t = v.trim();
    if (obligatoire && !t) return null;
    if (t.length > MAX_TEXTE) return null;
    return t;
  };
  const ref = texte(c.ref, true);
  const clientName = texte(c.clientName, true);
  const phone = texte(c.phone, true);
  const address = texte(c.address, true);
  const remark = texte(c.remark || '', false);
  if (ref === null || clientName === null || phone === null || address === null || remark === null) return null;
  if (!/^[0-9]{8}$/.test(phone)) return null;
  if (!/^WEB-[0-9]{6,20}$/.test(ref)) return null;
  if (typeof c.deliveryFee !== 'number' || !isFinite(c.deliveryFee) || c.deliveryFee < 0 || c.deliveryFee > 1000) return null;
  if (!Array.isArray(c.items) || c.items.length === 0 || c.items.length > MAX_LIGNES) return null;

  const items = [];
  for (const it of c.items) {
    if (!it || typeof it.productId !== 'string' || typeof it.variantId !== 'string') return null;
    if (!/^[A-Za-z0-9_-]{1,100}$/.test(it.productId) || it.variantId.length === 0 || it.variantId.length > 100) return null;
    if (!Number.isInteger(it.qty) || it.qty < 1 || it.qty > MAX_QTE_PAR_LIGNE) return null;
    items.push({ productId: it.productId, variantId: it.variantId, qty: it.qty });
  }
  // V2.35 : gouvernorat choisi par la cliente (code de la société de livraison Bestway).
  // Facultatif : une page ouverte avant la mise à jour n'en envoie pas ; un code inconnu est ignoré.
  const gouvernorat = CODES_GOUVERNORAT.includes(c.gouvernorat) ? c.gouvernorat : '';
  // V6.7 : références des commandes déjà passées depuis CET appareil (gardées
  // dans le téléphone ou le PC). Facultatif ; une valeur mal formée est ignorée.
  const refsAppareil = (Array.isArray(c.refsAppareil) ? c.refsAppareil : [])
    .filter(r => typeof r === 'string' && /^WEB-[0-9]{6,20}$/.test(r))
    .slice(0, 10);
  // V15.4 : numéro de la pub Meta d'où vient la cliente (facultatif).
  // Un numéro bizarre est simplement ignoré, jamais une raison de refuser la commande.
  const pub = typeof c.pub === 'string' && /^[0-9]{5,25}$/.test(c.pub) ? c.pub : '';

  return { ref, clientName, phone, address, remark, items, deliveryFee: c.deliveryFee, gouvernorat, refsAppareil, pub };
}

/* ---------- V12.6 : prévenir l'appli Stock d'une nouvelle commande ----------
   Liaison de service STOCK (wrangler.jsonc) vers le Worker « rosellestock »,
   porte interne « Notifications » : pas d'adresse sur Internet, pas de clé.
   On n'envoie NI le nom, NI le téléphone, NI l'adresse de la cliente :
   seulement les noms des articles, le nombre de pièces et le gouvernorat. */
const NOMS_GOUVERNORAT = {
  '2080': 'Ariana', '9000': 'Béja', '2013': 'Ben Arous', '7000': 'Bizerte', '6000': 'Gabès', '2100': 'Gafsa',
  '8100': 'Jendouba', '3100': 'Kairouan', '1200': 'Kasserine', '4200': 'Kébili', '2010': 'La Manouba', '7100': 'Le Kef',
  '5100': 'Mahdia', '4100': 'Médenine', '5000': 'Monastir', '8000': 'Nabeul', '3000': 'Sfax', '9100': 'Sidi Bouzid',
  '6100': 'Siliana', '4000': 'Sousse', '3200': 'Tataouine', '2200': 'Tozeur', '1000': 'Tunis', '1100': 'Zaghouan'
};
async function prevenirStock(env, commande, articles) {
  if (!env.STOCK || typeof env.STOCK.nouvelleCommande !== 'function') return;
  const pieces = commande.items.reduce((n, it) => n + it.qty, 0);
  const noms = Array.isArray(articles) ? articles.slice(0, 4).join(', ') + (articles.length > 4 ? '…' : '') : '';
  await env.STOCK.nouvelleCommande({
    ref: commande.ref,
    pieces,
    articles: noms ? (pieces > 1 ? pieces + ' pièces : ' : '') + noms : '',
    ville: NOMS_GOUVERNORAT[commande.gouvernorat] || ''
  });
}

// Les 24 gouvernorats (mêmes codes que dans le Stock et sur le site).
const CODES_GOUVERNORAT = ['2080', '9000', '2013', '7000', '6000', '2100', '8100', '3100', '1200', '4200', '2010', '7100',
  '5100', '4100', '5000', '8000', '3000', '9100', '6100', '4000', '3200', '2200', '1000', '1100'];

/* ---------- Frais de livraison (V2.29) ---------- */
// Même règle que fraisLivraison() du site : siteSettings/main > shipping.fee
// s'il s'agit d'un nombre positif ou nul, sinon 8 DT.
function fraisLivraison(reglages) {
  const champs = reglages && reglages.fields ? reglages.fields : {};
  const livraison = depuisFirestore(champs.shipping || null);
  const n = livraison && livraison.fee !== undefined && livraison.fee !== null && livraison.fee !== '' ? Number(livraison.fee) : NaN;
  return Number.isFinite(n) && n >= 0 ? n : FRAIS_PAR_DEFAUT;
}

/* ---------- Turnstile (V5.7) ---------- */
// Demande à Cloudflare si le jeton envoyé par la page est valable
// (une vraie personne, pas un robot). Chaque jeton ne sert qu'une fois.
async function verifierTurnstile(jetonPage, secret, ip) {
  if (typeof jetonPage !== 'string' || !jetonPage || jetonPage.length > 2048) return false;
  try {
    const corps = new FormData();
    corps.append('secret', secret);
    corps.append('response', jetonPage);
    if (ip) corps.append('remoteip', ip);
    const reponse = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', { method: 'POST', body: corps });
    const resultat = await reponse.json();
    return resultat && resultat.success === true;
  } catch (e) {
    console.error('Turnstile injoignable :', e && e.message);
    return false;
  }
}

/* ---------- Statistiques de visite (V5.7) ----------
   Avant, chaque visiteuse écrivait elle-même ses compteurs dans
   siteStats (il fallait donc App Check / reCAPTCHA). Maintenant la page
   envoie un petit « événement » ici, et c'est le Worker qui ajoute +1
   dans le bon tiroir du jour (même format qu'avant : le tableau de bord
   du Stock ne change pas). Les compteurs ne peuvent qu'augmenter de 1. */
const SOURCES = ['instagram', 'facebook', 'tiktok', 'google', 'whatsapp', 'direct', 'autre'];
const NB_TIROIRS = 50;

async function traiterStats(requete, env) {
  if (!env.FIREBASE_SA) return json({ ok: false, erreur: 'non-configure' }, 503);
  if (env.LIMITE_STATS) {
    const ip = requete.headers.get('CF-Connecting-IP') || 'inconnue';
    const { success } = await env.LIMITE_STATS.limit({ key: 'stats:' + ip });
    if (!success) return json({ ok: false, erreur: 'trop' }, 429);
  }
  let corps;
  try {
    corps = JSON.parse(await requete.text());
  } catch (e) {
    return json({ ok: false, erreur: 'invalide' }, 400);
  }
  const champs = champsStats(corps);
  if (!champs) return json({ ok: false, erreur: 'invalide' }, 400);
  const tiroir = Number.isInteger(corps.tiroir) && corps.tiroir >= 0 && corps.tiroir < NB_TIROIRS ? corps.tiroir : 0;
  const docId = jourTunisie() + '_' + String(tiroir).padStart(2, '0');
  try {
    const jeton = await jetonGoogle(JSON.parse(env.FIREBASE_SA));
    await appelFirestore(jeton, ':commit', {
      writes: [{
        update: { name: NOM_DOC('siteStats/' + docId), fields: {} },
        updateMask: { fieldPaths: [] },
        updateTransforms: champs.map(chemin => ({ fieldPath: chemin, increment: { integerValue: '1' } }))
      }]
    });
    return json({ ok: true });
  } catch (e) {
    console.error('Erreur stats :', e && e.message);
    return json({ ok: false, erreur: 'serveur' }, 500);
  }
}

// Transforme un événement envoyé par la page en liste de compteurs à
// augmenter. Tout ce qui ne correspond pas exactement est refusé (null).
function champsStats(ev) {
  if (!ev || typeof ev !== 'object') return null;
  const idValide = id => typeof id === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(id);
  const cle = id => '`' + id + '`'; // nom de champ « libre » (chiffres, tirets…)
  switch (ev.e) {
    case 'visite': {
      if (typeof ev.heure !== 'string' || !/^([01][0-9]|2[0-3])$/.test(ev.heure)) return null;
      const champs = ['sessions', 'hours.' + cle(ev.heure)];
      if (ev.nouveauJour === true) {
        champs.push('visitors');
        if (ev.nouvelleVisiteuse === true) champs.push('newVisitors');
        champs.push(ev.appareil === 'mobile' ? 'mobile' : 'desktop');
        champs.push('src.' + cle(SOURCES.includes(ev.source) ? ev.source : 'autre'));
      }
      return champs;
    }
    case 'vue': return idValide(ev.id) ? ['productViews.' + cle(ev.id)] : null;
    case 'panier': return idValide(ev.id) ? ['cartAdds.' + cle(ev.id)] : null;
    case 'panierSession': return ['cartSessions'];
    case 'commande': return ['checkouts'];
    default: return null;
  }
}

// Date du jour en Tunisie (AAAA-MM-JJ), comme le faisait le site.
function jourTunisie() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Tunis', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}

/* ---------- V6.6 / V6.7 : commandes en cours de la même cliente ----------
   La cliente est reconnue de deux façons :
     - son numéro de téléphone (V6.6) ;
     - les références des commandes passées depuis le même téléphone ou PC
       (V6.7, envoyées par la page), même si elle a tapé un autre numéro.
   Renvoie une Map « productId|variantId » -> pièces déjà commandées, en
   comptant seulement les colis pas encore confirmés et pas annulés /
   retournés / en dépôt (mêmes règles que les réservations du Stock).
   Une commande annulée ne bloque donc plus rien.
   Lu dans la transaction, pour que deux envois au même instant soient comptés. */
async function dejaCommandeParCliente(jeton, transaction, telephone, refsAppareil) {
  const requete = (champ, op, valeur) => appelFirestore(jeton, ':runQuery', {
    structuredQuery: {
      from: [{ collectionId: 'shipments' }],
      where: { fieldFilter: { field: { fieldPath: champ }, op, value: valeur } },
      limit: 100
    },
    transaction
  });
  const reponses = [];
  if (telephone) reponses.push(...await requete('phone', 'EQUAL', { stringValue: telephone }));
  if (refsAppareil && refsAppareil.length) {
    reponses.push(...await requete('ref', 'IN', { arrayValue: { values: refsAppareil.map(r => ({ stringValue: r })) } }));
  }

  const resultat = new Map();
  const dejaVus = new Set(); // un colis trouvé par les deux moyens n'est compté qu'une fois
  for (const r of reponses) {
    if (!r || !r.document || dejaVus.has(r.document.name)) continue;
    dejaVus.add(r.document.name);
    const colis = depuisFirestore({ mapValue: { fields: r.document.fields || {} } }) || {};
    if (colis.confirmed) continue;
    if (colis.status === 'returned' || colis.status === 'depot' || colis.status === 'cancelled') continue;
    for (const it of (Array.isArray(colis.items) ? colis.items : [])) {
      if (!it) continue;
      const cle = it.productId + '|' + it.variantId;
      resultat.set(cle, (resultat.get(cle) || 0) + (Number(it.qty) || 0));
    }
  }
  return resultat;
}

/* ---------- Transaction Firestore ---------- */
async function enregistrerAvecTransaction(jeton, commande) {
  // Quantités demandées, regroupées par article puis par variante.
  const parArticle = new Map();
  for (const it of commande.items) {
    if (!parArticle.has(it.productId)) parArticle.set(it.productId, new Map());
    const variantes = parArticle.get(it.productId);
    variantes.set(it.variantId, (variantes.get(it.variantId) || 0) + it.qty);
  }

  // V6.8 : les réglages du site (frais de livraison) sont lus AVANT la
  // transaction : ils ne sont plus « bloqués » pendant chaque commande, et
  // une modification dans Stock > Apparence ne gêne plus les commandes.
  let reglages = null;
  const lectureReglages = await appelFirestore(jeton, ':batchGet', { documents: [NOM_DOC('siteSettings/main')] });
  for (const r of lectureReglages) if (r.found) reglages = r.found;

  // V6.8 : le colis porte la référence de la commande comme nom de document
  // (ex. shipments/WEB-1761900000000123). Une même commande envoyée deux fois
  // ne peut donc pas créer deux colis.
  const nomColis = NOM_DOC('shipments/' + commande.ref);

  // V8.5 : quand beaucoup de clientes commandent le même article à la même
  // seconde, Firestore refuse certaines demandes (« 409 » : une autre commande
  // est en train de modifier le même article). Avant, on abandonnait après
  // 8 essais (environ 7 s), et pas de nouvel essai du tout si le refus arrivait
  // pendant la LECTURE. Maintenant, tout refus de ce type (à n'importe quelle
  // étape) est réessayé, pendant DUREE_MAX_COMMANDE_MS au maximum.
  // Aucun risque de doublon ni de survente : chaque essai repart de zéro et
  // relit le stock ; le colis porte la référence de la commande.
  const debut = Date.now();
  for (let essai = 1; essai <= ESSAIS_TRANSACTION; essai++) {
    let transaction = null;
    try {
      transaction = (await appelFirestore(jeton, ':beginTransaction', {})).transaction;

      // 1. Relire le stock affiché de chaque article, dans la transaction,
      //    ainsi que les réglages du site (frais de livraison, V2.29).
      const lecture = await appelFirestore(jeton, ':batchGet', {
        documents: [...parArticle.keys()].map(id => NOM_DOC('publicCatalog/' + id)).concat(nomColis),
        transaction
      });
      const fiches = new Map();
      let colisDejaLa = false;
      for (const r of lecture) {
        if (!r.found) continue;
        if (r.found.name === nomColis) colisDejaLa = true;
        else fiches.set(r.found.name.split('/').pop(), r.found);
      }
      // V6.8 : cette commande est déjà enregistrée (renvoi après une coupure
      // réseau) : on ne retire pas le stock une 2e fois, on répond « c'est bon ».
      if (colisDejaLa) {
        await appelFirestore(jeton, ':rollback', { transaction }).catch(() => {});
        return { ok: true, dejaEnregistree: true };
      }

      // V8.4 : pendant un test de charge, seuls les articles « TEST-CHARGE… »
      // sont permis : un test ne peut jamais retirer le stock d'un vrai article.
      if (commande.seulementArticleTest) {
        const tousDeTest = [...parArticle.keys()].every(id => {
          const fiche = fiches.get(id);
          const nom = fiche && fiche.fields && fiche.fields.name ? String(fiche.fields.name.stringValue || '') : '';
          return nom.startsWith(PREFIXE_ARTICLE_TEST);
        });
        if (!tousDeTest) {
          await appelFirestore(jeton, ':rollback', { transaction }).catch(() => {});
          return { ok: false, erreur: 'article-test' };
        }
      }

      // 1 bis (V6.6 / V6.7). Ce que la même cliente (même numéro ou même
      //    appareil) a déjà commandé et qui n'est pas encore confirmé (ni
      //    annulé, retourné ou en dépôt) : elle ne peut pas dépasser le stock
      //    réel en plusieurs fois.
      const dejaCommande = await dejaCommandeParCliente(jeton, transaction, commande.phone, commande.refsAppareil);

      // 2. Vérifier qu'il en reste assez, et préparer les nouvelles quantités.
      const manquants = [];
      const ecritures = [];
      for (const [productId, demandes] of parArticle) {
        const fiche = fiches.get(productId);
        const variantes = fiche ? depuisFirestore({ arrayValue: (fiche.fields.variants || {}).arrayValue || {} }) : [];
        for (const [variantId, qte] of demandes) {
          const v = variantes.find(x => x && x.id === variantId);
          // V6.3 : « dispo » = disponible du site (avec la marge −1) ;
          // « reste » = ce qu'UNE commande peut prendre, jamais plus que le
          // stock réel (maxCommande, envoyé par le Stock V5.6).
          const dispo = v ? Math.max(0, Number(v.qty) || 0) : 0;
          const max = v ? Number(v.maxCommande) : NaN;
          const deja = dejaCommande.get(productId + '|' + variantId) || 0; // V6.6
          const reste = Number.isFinite(max) ? Math.min(dispo, Math.max(0, max - deja)) : dispo;
          if (qte > reste) manquants.push({ productId, variantId, reste });
          else v.qty = dispo - qte;
        }
        if (fiche) {
          ecritures.push({
            update: { name: fiche.name, fields: { variants: versFirestore(variantes) } },
            updateMask: { fieldPaths: ['variants'] },
            currentDocument: { exists: true }
          });
        }
      }
      if (manquants.length) {
        await appelFirestore(jeton, ':rollback', { transaction }).catch(() => {});
        return { ok: false, erreur: 'stock', manquants };
      }

      // 3. Créer le colis (même format qu'avant) dans la même transaction.
      const colis = {
        ref: commande.ref,
        courier: '',
        clientName: commande.clientName,
        phone: commande.phone,
        address: commande.address,
        remark: commande.remark,
        status: 'transit',
        confirmed: false,
        items: commande.items,
        // V2.29 : les frais viennent des réglages du site, pas du navigateur
        // de la cliente (qui pourrait envoyer 0).
        deliveryFee: fraisLivraison(reglages),
        date: new Date().toISOString()
      };
      if (commande.gouvernorat) colis.gouvernorat = commande.gouvernorat; // V2.35
      if (commande.source) colis.source = commande.source; // V12.9 : 'instagram' ou 'facebook' (robot DM)
      if (commande.pub) colis.pub = commande.pub; // V15.4 : pub d'origine, lue par la page « Publicités » du Stock
      ecritures.push({
        update: { name: nomColis, fields: versFirestore(colis).mapValue.fields }, // V6.8 : nom = référence
        currentDocument: { exists: false }
      });

      await appelFirestore(jeton, ':commit', { writes: ecritures, transaction });
      // V12.6 : noms des articles commandés, pour la notification du Stock.
      const articles = [...parArticle.keys()].map(id => {
        const fiche = fiches.get(id);
        return fiche && fiche.fields && fiche.fields.name ? String(fiche.fields.name.stringValue || '') : '';
      }).filter(Boolean);
      return { ok: true, articles };
    } catch (e) {
      const occupe = e && (e.code === 409 || e.code === 'ABORTED' || e.code === 429 || e.code === 503);
      if (!occupe) throw e;
      // On libère la transaction ratée (sans attendre une erreur éventuelle)
      if (transaction) await appelFirestore(jeton, ':rollback', { transaction }).catch(() => {});
      if (Date.now() - debut > DUREE_MAX_COMMANDE_MS) break;
      // Attente de plus en plus longue (jusqu'à 1,5 s), avec une grande part de
      // hasard pour que les commandes ne repartent pas toutes ensemble.
      await attendre(Math.min(1500, 100 * essai) * (0.5 + Math.random()));
    }
  }
  throw new Error('Transaction impossible après plusieurs essais');
}

/* ---------- V8.4 : test de charge des commandes ----------
   Sert à vérifier, avant un lancement, que le site tient quand beaucoup de
   commandes arrivent à la même seconde (page /test-charge.html).
   Sécurité :
     - tout est ÉTEINT tant que la clé secrète TEST_CHARGE_CLE (au moins
       24 caractères) n'est pas ajoutée dans Cloudflare (Workers >
       rosellestore > Paramètres > Variables et secrets, type « Secret ») ;
     - après le test, on SUPPRIME cette clé : le mode test n'existe plus ;
     - même avec la clé, seuls les articles « TEST-CHARGE… » sont touchés. */
const PREFIXE_ARTICLE_TEST = 'TEST-CHARGE';
const NOM_CLIENT_TEST = 'TEST CHARGE';

// Vrai si la page a envoyé la bonne clé de test. Les deux clés sont
// comparées par leur empreinte (SHA-256), en temps constant.
async function cleTestValable(requete, env) {
  const attendue = typeof env.TEST_CHARGE_CLE === 'string' ? env.TEST_CHARGE_CLE : '';
  const recue = requete.headers.get('X-Test-Charge') || '';
  if (attendue.length < 24 || !recue || recue.length > 200) return false;
  const empreinte = async (texte) => new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(texte)));
  const [a, b] = await Promise.all([empreinte(attendue), empreinte(recue)]);
  let difference = 0;
  for (let i = 0; i < a.length; i++) difference |= a[i] ^ b[i];
  return difference === 0;
}

// Efface les faux colis du test (client « TEST CHARGE », créés par le site),
// par paquets de 200. La page rappelle tant qu'il en reste.
async function nettoyerTestCharge(requete, env) {
  if (!(await cleTestValable(requete, env))) return json({ ok: false, erreur: 'refuse' }, 403);
  if (!env.FIREBASE_SA) return json({ ok: false, erreur: 'non-configure' }, 503);
  try {
    const jeton = await jetonGoogle(JSON.parse(env.FIREBASE_SA));
    const reponses = await appelFirestore(jeton, ':runQuery', {
      structuredQuery: {
        from: [{ collectionId: 'shipments' }],
        where: { fieldFilter: { field: { fieldPath: 'clientName' }, op: 'EQUAL', value: { stringValue: NOM_CLIENT_TEST } } },
        limit: 200
      }
    });
    // Double sécurité : nom du client exact ET référence du site (WEB-…)
    const noms = reponses
      .filter(r => r && r.document && r.document.fields
        && r.document.fields.clientName && r.document.fields.clientName.stringValue === NOM_CLIENT_TEST
        && /\/shipments\/WEB-[0-9]{6,20}$/.test(r.document.name))
      .map(r => r.document.name);
    if (noms.length) await appelFirestore(jeton, ':commit', { writes: noms.map(nom => ({ delete: nom })) });
    return json({ ok: true, effaces: noms.length, encore: noms.length === 200 });
  } catch (e) {
    console.error('Erreur nettoyage test :', e && e.message);
    return json({ ok: false, erreur: 'serveur' }, 500);
  }
}

/* ---------- V6.8 : ce colis existe-t-il déjà ? ---------- */
async function colisExiste(jeton, ref) {
  const lecture = await appelFirestore(jeton, ':batchGet', { documents: [NOM_DOC('shipments/' + ref)] });
  return lecture.some(r => r && r.found);
}

async function appelFirestore(jeton, action, corps) {
  const reponse = await fetch(BASE + action, {
    method: 'POST',
    headers: { 'Authorization': 'Bearer ' + jeton, 'Content-Type': 'application/json' },
    body: JSON.stringify(corps)
  });
  const donnees = await reponse.json().catch(() => ({}));
  if (!reponse.ok) {
    const erreur = new Error('Firestore ' + action + ' : ' + reponse.status + ' ' + ((donnees.error && donnees.error.message) || ''));
    erreur.code = reponse.status;
    throw erreur;
  }
  return donnees;
}

/* ---------- Conversion JavaScript <-> format Firestore ---------- */
function versFirestore(v) {
  if (v === null || v === undefined) return { nullValue: null };
  if (typeof v === 'boolean') return { booleanValue: v };
  if (typeof v === 'number') return Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v };
  if (typeof v === 'string') return { stringValue: v };
  if (Array.isArray(v)) return { arrayValue: { values: v.map(versFirestore) } };
  const fields = {};
  for (const k of Object.keys(v)) fields[k] = versFirestore(v[k]);
  return { mapValue: { fields } };
}

function depuisFirestore(v) {
  if (!v) return null;
  if ('nullValue' in v) return null;
  if ('booleanValue' in v) return v.booleanValue;
  if ('integerValue' in v) return Number(v.integerValue);
  if ('doubleValue' in v) return v.doubleValue;
  if ('stringValue' in v) return v.stringValue;
  if ('timestampValue' in v) return v.timestampValue;
  if ('arrayValue' in v) return (v.arrayValue.values || []).map(depuisFirestore);
  if ('mapValue' in v) {
    const objet = {};
    const champs = v.mapValue.fields || {};
    for (const k of Object.keys(champs)) objet[k] = depuisFirestore(champs[k]);
    return objet;
  }
  return null;
}

/* ---------- Connexion à Google avec la clé de service ---------- */
// Le jeton est valable 1 h : on le garde en mémoire ~50 min pour ne pas
// le redemander à chaque commande.
let jetonEnCache = null;

async function jetonGoogle(compte) {
  const maintenant = Math.floor(Date.now() / 1000);
  if (jetonEnCache && jetonEnCache.expire > maintenant + 60 && jetonEnCache.email === compte.client_email) {
    return jetonEnCache.valeur;
  }
  const entete = { alg: 'RS256', typ: 'JWT' };
  const contenu = {
    iss: compte.client_email,
    scope: 'https://www.googleapis.com/auth/datastore',
    aud: 'https://oauth2.googleapis.com/token',
    iat: maintenant,
    exp: maintenant + 3600
  };
  const aSigner = base64url(JSON.stringify(entete)) + '.' + base64url(JSON.stringify(contenu));
  const cle = await crypto.subtle.importKey(
    'pkcs8',
    pemVersOctets(compte.private_key),
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const signature = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', cle, new TextEncoder().encode(aSigner));
  const jwt = aSigner + '.' + base64url(new Uint8Array(signature));

  const reponse = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'grant_type=' + encodeURIComponent('urn:ietf:params:oauth:grant-type:jwt-bearer') + '&assertion=' + jwt
  });
  const donnees = await reponse.json();
  if (!reponse.ok || !donnees.access_token) throw new Error('Connexion Google refusée : ' + reponse.status);
  jetonEnCache = { valeur: donnees.access_token, expire: maintenant + (donnees.expires_in || 3600) - 600, email: compte.client_email };
  return jetonEnCache.valeur;
}

function pemVersOctets(pem) {
  const b64 = String(pem).replace(/-----[^-]+-----/g, '').replace(/\s+/g, '');
  const binaire = atob(b64);
  const octets = new Uint8Array(binaire.length);
  for (let i = 0; i < binaire.length; i++) octets[i] = binaire.charCodeAt(i);
  return octets.buffer;
}

function base64url(donnee) {
  const octets = typeof donnee === 'string' ? new TextEncoder().encode(donnee) : donnee;
  let binaire = '';
  for (const o of octets) binaire += String.fromCharCode(o);
  return btoa(binaire).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/* ---------- Petits outils ---------- */
// V6.8 : idAuto() retiré : le colis porte maintenant la référence de la commande.

function attendre(ms) {
  return new Promise(r => setTimeout(r, ms));
}

function json(objet, statut = 200) {
  return new Response(JSON.stringify(objet), {
    status: statut,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }
  });
}

/* ---------- V9.9 : réglages de l'image d'accueil ----------
   L'accueil s'affiche tout de suite, avant Firebase (voir « AFFICHAGE IMMÉDIAT »
   dans index.html). À la 1re visite, le site demande ici le recadrage de l'image
   choisi dans le Stock, pour la poser directement au bon endroit.
   - Lecture PUBLIQUE de siteSettings/main (champ hero seulement), sans jeton :
     les règles Firestore permettent déjà à tout le monde de lire ce document.
   - Réponse gardée 60 s dans la mémoire de Cloudflare : même avec 50 000 visites,
     Firestore n'est lu qu'environ une fois par minute (et par centre Cloudflare).
   - Aucune donnée privée : seulement le recadrage et « image perso oui/non ». */
async function servirAccueil(url, ctx) {
  const cle = new Request(`${url.origin}/api/accueil`, { method: 'GET' });
  const cache = caches.default;
  const enMemoire = await cache.match(cle);
  if (enMemoire) return enMemoire;

  let hero = {};
  try {
    const r = await fetch(`${BASE}/siteSettings/main?mask.fieldPaths=hero`);
    if (!r.ok) return json({ ok: false }, 502);
    const doc = await r.json();
    hero = (doc.fields && doc.fields.hero && doc.fields.hero.mapValue && doc.fields.hero.mapValue.fields) || {};
  } catch (e) {
    return json({ ok: false }, 502);
  }
  // Recadrage { x, y, z } lu dans le format Firestore, bornes identiques au site
  const nombre = v => v ? Number(v.integerValue !== undefined ? v.integerValue : v.doubleValue) : NaN;
  const borne = (v, min, max, defaut) => (isFinite(v) ? Math.min(max, Math.max(min, v)) : defaut);
  const recadrage = champ => {
    const f = champ && champ.mapValue && champ.mapValue.fields;
    if (!f) return null;
    return { x: borne(nombre(f.x), 0, 100, 50), y: borne(nombre(f.y), 0, 100, 50), z: borne(nombre(f.z), 1, 3, 1) };
  };
  const texte = champ => (champ && typeof champ.stringValue === 'string' ? champ.stringValue.trim() : '');
  // V10.2 : vidéo envoyée depuis le Stock (sans image choisie) : on donne sa 1re image,
  // pour l'afficher tout de suite à la 1re visite au lieu d'un accueil vide.
  const typeHero = texte(hero.type);
  const fichierVideo = typeHero !== 'image' && !texte(hero.posterUrl) ? fichierVideoAccueil(texte(hero.mediaUrl)) : '';
  const reponse = new Response(JSON.stringify({
    ok: true,
    imageTel: fichierVideo ? `/vid/${VIDEO_ACCUEIL.tel.image}/${fichierVideo}.jpg` : '',
    imagePc: fichierVideo ? `/vid/${VIDEO_ACCUEIL.pc.image}/${fichierVideo}.jpg` : '',
    // Vidéo ou image choisie dans le Stock : l'image par défaut ne doit pas s'afficher
    perso: !!(texte(hero.mediaUrl) || texte(hero.posterUrl)),
    tel: recadrage(hero.mediaCrop),
    pc: recadrage(hero.mediaCropPc)
  }), {
    status: 200,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'public, max-age=60' }
  });
  ctx.waitUntil(cache.put(cle, reponse.clone()));
  return reponse;
}

/* ---------- V6.3 : relais des photos Cloudinary ----------
   Le site demande ses photos à /img/<réglage>/<fichier> au lieu de
   res.cloudinary.com. Ce Worker :
     1. vérifie que le réglage fait partie de ceux du site (personne ne peut
        s'en servir pour fabriquer des milliers de copies chez Cloudinary) ;
     2. cherche la photo dans la mémoire (cache) de Cloudflare ;
     3. sinon la demande UNE fois à Cloudinary et la garde 1 an.
   Résultat : Cloudinary n'envoie chaque photo qu'une fois par centre
   Cloudflare, au lieu d'une fois par visiteuse (trafic Cloudinary ≈ 0). */
const CLOUD_PHOTOS = 'vmmsu4z6';
// Exactement les réglages fabriqués par photoOptimisee() dans public/index.html
// V7.2 : ar_5:14 (= 1/2.8, accepté par Cloudinary). ar_1:2.8 reste permis pour les
// pages déjà ouvertes avant la mise à jour (Cloudinary le refuse pour certaines photos).
// V9.6 : les formes choisies bloc par bloc depuis la V8.6 (arche douce 2:3,
// rectangle et coins arrondis 3:4, rond 1:1) manquaient ici : leurs photos non
// recadrées étaient refusées (photo cassée, ex. tuile « Robes » en rond).
const REGLAGE_PHOTO_PERMIS = /^f_auto,q_auto:(good|best),(c_limit|c_lfill,ar_(?:1:2\.8|5:14|2:3|3:4|1:1),g_center),w_(\d{3,4})$/;
// Fichier : numéro de version facultatif puis nom, sans « .. » ni caractères bizarres
const FICHIER_PHOTO_PERMIS = /^(v\d+\/)?[A-Za-z0-9_\-]+(\/[A-Za-z0-9_\-]+)*(\.(jpe?g|png|webp|gif|avif|heic))?$/i;

async function servirPhoto(requete, url, env, ctx) {
  if (requete.method !== 'GET' && requete.method !== 'HEAD') {
    return new Response('Méthode refusée', { status: 405 });
  }
  const reste = url.pathname.slice('/img/'.length);
  const coupure = reste.indexOf('/');
  const reglage = coupure > 0 ? reste.slice(0, coupure) : '';
  const fichier = coupure > 0 ? reste.slice(coupure + 1) : '';
  const verif = reglage.match(REGLAGE_PHOTO_PERMIS);
  const largeur = verif ? Number(verif[3]) : 0;
  // Largeurs du site : paliers de 200 px, de 200 à 2400
  if (!verif || largeur < 200 || largeur > 2400 || largeur % 200 !== 0 || !FICHIER_PHOTO_PERMIS.test(fichier)) {
    return new Response('Photo introuvable', { status: 404 });
  }

  // Format choisi selon le navigateur (comme f_auto) : AVIF, sinon WebP, sinon JPEG.
  // Le format fait partie de l'adresse gardée en mémoire : un vieux téléphone
  // ne reçoit jamais une photo AVIF qu'il ne sait pas lire.
  const accepte = requete.headers.get('Accept') || '';
  const format = accepte.includes('image/avif') ? 'f_avif' : accepte.includes('image/webp') ? 'f_webp' : 'f_jpg';
  const reglageFinal = reglage.replace('f_auto', format);
  const cle = new Request(`${url.origin}/img/${reglageFinal}/${fichier}`, { method: 'GET' });

  const cache = caches.default;
  const enMemoire = await cache.match(cle);
  if (enMemoire) return enMemoire;

  // V12.5 : d'abord chez Cloudflare (original rangé dans R2, taille préparée par
  // Cloudflare Images). Cloudinary n'est plus utilisé que si ce chemin échoue.
  const parCloudflare = await photoDepuisR2(env, fichier, verif, format);
  if (parCloudflare) {
    ctx.waitUntil(cache.put(cle, parCloudflare.clone()));
    return parCloudflare;
  }

  const origine = await fetch(`https://res.cloudinary.com/${CLOUD_PHOTOS}/image/upload/${reglageFinal}/${fichier}`);
  if (!origine.ok) {
    // Erreur Cloudinary : rien n'est gardé, le site rechargera la photo directement
    return new Response('Photo indisponible', { status: origine.status === 404 ? 404 : 502, headers: { 'Cache-Control': 'no-store' } });
  }
  const reponse = new Response(origine.body, {
    status: 200,
    headers: {
      'Content-Type': origine.headers.get('Content-Type') || 'image/jpeg',
      // Une adresse Cloudinary ne change jamais de contenu : 1 an dans le téléphone aussi
      'Cache-Control': 'public, max-age=31536000, immutable',
      'Vary': 'Accept',
      'X-Content-Type-Options': 'nosniff'
    }
  });
  ctx.waitUntil(cache.put(cle, reponse.clone()));
  return reponse;
}

/* ---------- V12.5 : photos rangées chez Cloudflare (R2) ----------
   But : ne plus dépendre de Cloudinary (25 crédits gratuits par mois, presque
   tous partis en téléchargements), SANS baisser la qualité.
     - PHOTOS (R2) garde l'ORIGINAL de chaque photo, octet pour octet. La 1re fois
       qu'une photo est demandée, le Worker prend l'original chez Cloudinary (une
       seule fois pour toujours) et le range dans R2 sous « cloudinary/<fichier> ».
       Les adresses enregistrées dans Firestore ne changent donc pas.
     - IMAGES (Cloudflare Images) fabrique la taille demandée à partir de cet
       original : mêmes largeurs, même découpe et même format (AVIF / WebP / JPEG)
       qu'avant, qualité 92 (« best ») ou 85 (« good »).
   Prix : R2 gratuit jusqu'à 10 Go ; Images gratuit jusqu'à 5 000 tailles
   différentes par mois (le format ne compte pas). Au-delà, rien n'est facturé :
   Cloudflare refuse, et ce code renvoie null → la photo vient de Cloudinary
   comme avant. Même chose si R2 ou Images n'est pas branché, ou en cas d'erreur.
   Retour arrière : retirer les liaisons PHOTOS / IMAGES de wrangler.jsonc. */
const QUALITE_PHOTO = { best: 92, good: 85 };
const TYPE_PHOTO = { f_avif: 'image/avif', f_webp: 'image/webp', f_jpg: 'image/jpeg' };
const TAILLE_MAX_ORIGINAL = 20 * 1024 * 1024; // limite de Cloudflare Images (20 Mo)

// verif = résultat de REGLAGE_PHOTO_PERMIS : [1] good|best, [2] découpe, [3] largeur
async function photoDepuisR2(env, fichier, verif, format) {
  if (!env.PHOTOS || !env.IMAGES) return null;
  try {
    const octets = await originalDansR2(env, fichier);
    if (!octets) return null;

    // Même découpe que Cloudinary :
    // - c_limit : réduite à la largeur demandée, jamais agrandie ;
    // - c_lfill,ar_L:H,g_center : découpée au centre à la forme L:H, jamais agrandie.
    const largeur = Number(verif[3]);
    const forme = verif[2].match(/ar_(\d+(?:\.\d+)?):(\d+(?:\.\d+)?)/);
    const taille = forme
      ? { width: largeur, height: Math.round(largeur * Number(forme[2]) / Number(forme[1])), fit: 'aspect-crop', gravity: 'center' }
      : { width: largeur, fit: 'scale-down' };

    const resultat = await env.IMAGES
      .input(new Response(octets).body)
      .transform(taille)
      .output({ format: TYPE_PHOTO[format], quality: QUALITE_PHOTO[verif[1]] || 92 });
    const brute = resultat.response();
    if (!brute.ok) return null;
    return new Response(brute.body, {
      status: 200,
      headers: {
        'Content-Type': brute.headers.get('Content-Type') || TYPE_PHOTO[format],
        'Cache-Control': 'public, max-age=31536000, immutable',
        'Vary': 'Accept',
        'X-Content-Type-Options': 'nosniff',
        'X-Photo-Source': 'r2'   // pour vérifier d'où vient la photo
      }
    });
  } catch (e) {
    console.log('photo R2 indisponible, secours Cloudinary', fichier, String(e && e.message || e));
    return null;
  }
}

// Original de la photo : depuis R2 ; s'il n'y est pas encore, pris UNE fois chez
// Cloudinary (adresse sans réglage = fichier envoyé, sans retouche) puis rangé dans R2.
async function originalDansR2(env, fichier) {
  const cleR2 = 'cloudinary/' + fichier;
  const objet = await env.PHOTOS.get(cleR2);
  if (objet) return await objet.arrayBuffer();
  const rep = await fetch(`https://res.cloudinary.com/${CLOUD_PHOTOS}/image/upload/${fichier}`);
  if (!rep.ok) return null;
  const octets = await rep.arrayBuffer();
  if (!octets.byteLength || octets.byteLength > TAILLE_MAX_ORIGINAL) return null;
  try {
    await env.PHOTOS.put(cleR2, octets.slice(0), {
      httpMetadata: { contentType: rep.headers.get('Content-Type') || 'image/jpeg' }
    });
  } catch (e) { /* pas grave : on réessaiera à la prochaine demande */ }
  return octets;
}

/* ---------- V10.2 : relais de la vidéo d'accueil ----------
   La vidéo d'accueil peut maintenant être envoyée depuis le Stock (Apparence >
   Accueil). Elle part sur Cloudinary, qui prépare dès l'envoi 2 versions
   (téléphone en hauteur, PC en largeur) et leur 1re image (« eager »).
   Le site les demande à /vid/<réglage>/<fichier>.mp4 (ou .jpg) ; ce Worker :
     1. n'accepte QUE ces 4 réglages (liste identique dans public/index.html
        et dans le Worker du Stock) : personne ne peut fabriquer d'autres copies ;
     2. sert la vidéo depuis la mémoire de Cloudflare (gardée 1 an) ;
     3. sinon la passe directement depuis Cloudinary ET la met en mémoire
        en arrière-plan : Cloudinary ne l'envoie qu'une fois par centre Cloudflare.
   L'iPhone lit une vidéo par morceaux (« Range ») : la mémoire de Cloudflare
   sait répondre morceau par morceau ; sinon le morceau est demandé à Cloudinary. */
const VIDEO_ACCUEIL = {
  // Version téléphone allégée (voir public/index.html)
  tel: { video: 'c_crop,ar_9:16,g_center/ac_none,c_limit,h_1920,q_auto:good,br_1200k,vc_h264', image: 'so_0,c_crop,ar_9:16,g_center/c_limit,h_1920,q_auto:good' },
  pc: { video: 'ac_none,c_limit,w_1920,h_1080,q_90,br_5000k,vc_h264', image: 'so_0,c_limit,w_1920,h_1080,q_auto:good' }
};
// V10.4 : réglages de la V10.2 (qualité plus basse) encore acceptés quelque temps : un
// téléphone peut avoir gardé en mémoire l'ancien haut d'accueil (affichage immédiat V9.9).
// V12.1 : l'ancien réglage téléphone V10.4 (q_90, br_4000k) reste accepté pour les téléphones
// qui ont gardé l'ancien haut d'accueil en mémoire.
const REGLAGES_VIDEO_PERMIS = [VIDEO_ACCUEIL.tel.video, VIDEO_ACCUEIL.pc.video,
  'c_crop,ar_9:16,g_center/ac_none,c_limit,h_1920,q_90,br_4000k,vc_h264',
  'ac_none,c_fill,ar_9:16,g_center,h_1080,q_auto:good,br_1800k,vc_h264', 'ac_none,c_limit,w_1920,h_1080,q_auto:good,br_3000k,vc_h264'];
const REGLAGES_IMAGE_VIDEO_PERMIS = [VIDEO_ACCUEIL.tel.image, VIDEO_ACCUEIL.pc.image, 'so_0,c_fill,ar_9:16,g_center,h_1080,q_auto:good'];
// Fichier : numéro de version facultatif puis nom, sans « .. » ni caractères bizarres
// Copies vers la mémoire déjà lancées sur cette machine (évite de télécharger 10 fois la vidéo)
const copiesEnCours = new Set();
const FICHIER_VIDEO_PERMIS = /^((?:v\d+\/)?[A-Za-z0-9_\-]+(?:\/[A-Za-z0-9_\-]+)*)\.(mp4|jpg)$/;

// Adresse Cloudinary d'une vidéo du compte du site -> « v123/nom » ; sinon ''.
function fichierVideoAccueil(adresse) {
  const m = String(adresse || '').match(/^https:\/\/res\.cloudinary\.com\/([^/]+)\/video\/upload\/((?:v\d+\/)?[A-Za-z0-9_\-]+(?:\/[A-Za-z0-9_\-]+)*)\.(mp4|mov|webm|m4v)$/i);
  return m && m[1] === CLOUD_PHOTOS ? m[2] : '';
}

async function servirVideo(requete, url, env, ctx) {
  if (requete.method !== 'GET' && requete.method !== 'HEAD') {
    return new Response('Méthode refusée', { status: 405 });
  }
  const reste = url.pathname.slice('/vid/'.length);
  // V10.4 : un réglage peut contenir « / » (découpe puis réduction) : on cherche lequel
  // des réglages permis commence l'adresse, le reste est le nom du fichier.
  const reglage = [...REGLAGES_VIDEO_PERMIS, ...REGLAGES_IMAGE_VIDEO_PERMIS].find(r => reste.startsWith(r + '/')) || '';
  const fichier = reglage ? reste.slice(reglage.length + 1) : '';
  const verif = fichier.match(FICHIER_VIDEO_PERMIS);
  const estVideo = verif && verif[2] === 'mp4' && REGLAGES_VIDEO_PERMIS.includes(reglage);
  const estImage = verif && verif[2] === 'jpg' && REGLAGES_IMAGE_VIDEO_PERMIS.includes(reglage);
  if (!estVideo && !estImage) return new Response('Vidéo introuvable', { status: 404 });

  const adresseCloudinary = `https://res.cloudinary.com/${CLOUD_PHOTOS}/video/upload/${reglage}/${fichier}`;
  const cle = new Request(`${url.origin}/vid/${reglage}/${fichier}`, { method: 'GET' });
  const cache = caches.default;
  const morceau = requete.headers.get('Range');

  // 1) En mémoire : Cloudflare répond lui-même, morceau compris (réponse 206)
  const enMemoire = await cache.match(morceau ? new Request(cle.url, { headers: { Range: morceau } }) : cle);
  if (enMemoire) return enMemoire;

  // V12.5 : 2) Déjà rangée chez Cloudflare (R2) : servie de là, sans Cloudinary.
  //    En arrière-plan, la vidéo entière est remise dans la mémoire de ce centre
  //    (les morceaux suivants ne coûtent alors même plus une lecture R2).
  const cleR2 = 'video/' + reglage + '/' + fichier;
  if (env.PHOTOS) {
    try {
      const objet = await env.PHOTOS.get(cleR2, morceau ? { range: requete.headers } : {});
      if (objet && objet.body) {
        if (!copiesEnCours.has(cle.url)) ctx.waitUntil((async () => {
          copiesEnCours.add(cle.url);
          try {
            const entier = await env.PHOTOS.get(cleR2);
            if (entier) await cache.put(cle, new Response(entier.body, { status: 200, headers: entetesVideoR2(entier, estVideo) }));
          } catch (e) { /* pas grave */ }
          finally { copiesEnCours.delete(cle.url); }
        })());
        return reponseVideoR2(objet, estVideo, !!morceau);
      }
    } catch (e) {
      console.log('vidéo R2 indisponible, secours Cloudinary', fichier, String(e && e.message || e));
    }
  }

  // 3) Pas encore chez Cloudflare : copie complète gardée en arrière-plan (une seule
  //    fois par machine Cloudflare : l'iPhone demande plusieurs morceaux d'affilée),
  //    V12.5 : dans R2 (pour toujours) ET dans la mémoire de ce centre...
  if (!copiesEnCours.has(cle.url)) ctx.waitUntil((async () => {
    copiesEnCours.add(cle.url);
    try {
      const complet = await fetch(adresseCloudinary);
      // Vidéo encore en préparation chez Cloudinary, ou erreur : rien n'est gardé
      if (!complet.ok || complet.status !== 200) return;
      const octets = await complet.arrayBuffer();
      if (env.PHOTOS && octets.byteLength > 0 && octets.byteLength <= 100 * 1024 * 1024) {
        try {
          await env.PHOTOS.put(cleR2, octets.slice(0), {
            httpMetadata: { contentType: complet.headers.get('Content-Type') || (estVideo ? 'video/mp4' : 'image/jpeg') }
          });
        } catch (e) { /* pas grave : on réessaiera à la prochaine visite */ }
      }
      await cache.put(cle, new Response(octets, { status: 200, headers: entetesVideo(complet, estVideo) }));
    } catch (e) { /* pas grave : on réessaiera à la prochaine visite */ }
    finally { copiesEnCours.delete(cle.url); }
  })());

  // ... et la cliente reçoit tout de suite la réponse de Cloudinary (morceau demandé compris)
  const origine = await fetch(adresseCloudinary, morceau ? { headers: { Range: morceau } } : {});
  if (!origine.ok) {
    // Vidéo en préparation (quelques minutes après l'envoi) : le site garde l'image d'attente
    return new Response('Vidéo indisponible', { status: origine.status === 404 ? 404 : 503, headers: { 'Cache-Control': 'no-store' } });
  }
  const entetes = entetesVideo(origine, estVideo);
  for (const nom of ['Content-Range', 'Content-Length']) {
    const valeur = origine.headers.get(nom);
    if (valeur) entetes.set(nom, valeur);
  }
  return new Response(origine.body, { status: origine.status, headers: entetes });
}

// V12.5 : réponse depuis R2, entière (200) ou morceau demandé par l'iPhone (206).
function reponseVideoR2(objet, estVideo, morceauDemande) {
  const entetes = entetesVideoR2(objet, estVideo);
  const total = objet.size;
  const r = objet.range;
  if (morceauDemande && r && total) {
    let debut, longueur;
    if (r.suffix !== undefined) { longueur = Math.min(r.suffix, total); debut = total - longueur; }
    else { debut = r.offset || 0; longueur = r.length !== undefined ? r.length : total - debut; }
    entetes.set('Content-Range', `bytes ${debut}-${debut + longueur - 1}/${total}`);
    entetes.set('Content-Length', String(longueur));
    return new Response(objet.body, { status: 206, headers: entetes });
  }
  if (total) entetes.set('Content-Length', String(total));
  return new Response(objet.body, { status: 200, headers: entetes });
}

function entetesVideoR2(objet, estVideo) {
  const type = (objet.httpMetadata && objet.httpMetadata.contentType) || (estVideo ? 'video/mp4' : 'image/jpeg');
  return entetesVideo({ headers: new Headers({ 'Content-Type': type }) }, estVideo);
}

// En-têtes communs : type du fichier, mémoire 1 an (une adresse Cloudinary ne change
// jamais de contenu), lecture par morceaux possible.
function entetesVideo(origine, estVideo) {
  const h = new Headers();
  h.set('Content-Type', origine.headers.get('Content-Type') || (estVideo ? 'video/mp4' : 'image/jpeg'));
  h.set('Cache-Control', 'public, max-age=31536000, immutable');
  h.set('Accept-Ranges', 'bytes');
  h.set('X-Content-Type-Options', 'nosniff');
  return h;
}

/* ---------- Chatbot DM (V12.9) ----------
   Route : POST /api/orders-from-chatbot
   Sert à un robot de messages (ManyChat, ou notre propre robot) pour créer
   une commande EXACTEMENT comme le site :
     - même vérification des champs (verifierCommande) ;
     - même transaction anti-survente et anti-doublon (enregistrerAvecTransaction) ;
     - même limite « 1 commande par minute et par téléphone » ;
     - même notification « Nouvelle commande » dans l'appli Stock.
   Sécurité : pas de Turnstile (aucune page n'est affichée), mais une clé
   secrète CHATBOT_SECRET (au moins 32 caractères, rangée dans Cloudflare),
   envoyée dans l'en-tête « Authorization: Bearer <clé> ».
   Sans la clé installée, la route est ÉTEINTE (réponse 404). */
const CANAUX_CHATBOT = ['instagram', 'facebook'];

async function traiterCommandeChatbot(requete, env, ctx) {
  // Route éteinte tant que la clé n'est pas installée
  if (typeof env.CHATBOT_SECRET !== 'string' || env.CHATBOT_SECRET.length < 32) {
    return json({ ok: false, erreur: 'introuvable' }, 404);
  }
  if (!(await cleChatbotValable(requete, env))) return json({ ok: false, erreur: 'non-autorise' }, 401);

  let corps;
  try {
    corps = await requete.json();
  } catch (e) {
    return json({ ok: false, erreur: 'invalide' }, 400);
  }
  const commande = await commandeDepuisChatbot(corps);
  if (!commande) return json({ ok: false, erreur: 'invalide' }, 400);

  const resultat = await creerCommandeChatbot(env, ctx, commande);
  return json(resultat.reponse, resultat.statut);
}

// Compare la clé reçue à CHATBOT_SECRET par leur empreinte (SHA-256),
// en temps constant (même méthode que cleTestValable).
async function cleChatbotValable(requete, env) {
  const entete = requete.headers.get('Authorization') || '';
  const recue = entete.startsWith('Bearer ') ? entete.slice(7) : '';
  if (!recue || recue.length > 200) return false;
  const empreinte = async (texte) => new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(texte)));
  const [a, b] = await Promise.all([empreinte(env.CHATBOT_SECRET), empreinte(recue)]);
  let difference = 0;
  for (let i = 0; i < a.length; i++) difference |= a[i] ^ b[i];
  return difference === 0;
}

// Transforme le JSON du robot en commande au format du site, puis la fait
// passer par verifierCommande (mêmes règles que le formulaire).
// Renvoie la commande propre, ou null si quelque chose ne va pas.
async function commandeDepuisChatbot(c) {
  if (!c || typeof c !== 'object') return null;
  if (!CANAUX_CHATBOT.includes(c.canal)) return null;
  if (typeof c.idConversation !== 'string' || !/^[0-9A-Za-z_-]{1,200}$/.test(c.idConversation)) return null;
  if (!Number.isInteger(c.numeroCommande) || c.numeroCommande < 1 || c.numeroCommande > 999) return null;
  const client = c.client || {};
  const livraison = c.livraison || {};

  // Téléphone : on enlève espaces, points, tirets et l'indicatif +216 / 00216.
  const telephone = String(client.telephone || '').replace(/[\s.\-]/g, '').replace(/^(\+216|00216)/, '');
  const ville = typeof livraison.ville === 'string' ? livraison.ville.trim() : '';
  const adresse = typeof livraison.adresse === 'string' ? livraison.adresse.trim() : '';
  if (!ville || !adresse) return null;
  // Gouvernorat OBLIGATOIRE ici (Bestway en a besoin) : un des 24 codes.
  if (!CODES_GOUVERNORAT.includes(livraison.gouvernorat)) return null;

  // ANTI-DOUBLON : la référence est calculée à partir du canal, de la
  // conversation et du numéro de commande du robot. Si Meta ou le robot
  // renvoie le même message, on retombe sur la même référence : pas de 2e colis.
  // 18 chiffres (le site en utilise 16) : jamais la même qu'une commande du site.
  const empreinte = new Uint8Array(await crypto.subtle.digest('SHA-256',
    new TextEncoder().encode(c.canal + '|' + c.idConversation + '|' + c.numeroCommande)));
  let chiffres = '';
  for (let i = 0; chiffres.length < 18; i++) chiffres += String(empreinte[i] % 10);
  const ref = 'WEB-' + chiffres;

  const remarqueRobot = c.canal === 'instagram' ? 'Commande DM Instagram' : 'Commande DM Facebook';
  const remarqueCliente = typeof c.remarque === 'string' ? c.remarque.trim() : '';

  const propre = verifierCommande({
    ref,
    clientName: client.nom,
    phone: telephone,
    // Comme le site : la ville au début de l'adresse (Bestway n'a pas de champ « ville »).
    address: (ville + ', ' + adresse).slice(0, MAX_TEXTE),
    remark: (remarqueRobot + (remarqueCliente ? ' : ' + remarqueCliente : '')).slice(0, MAX_TEXTE),
    deliveryFee: 0, // ignoré : les vrais frais viennent de siteSettings dans la transaction
    gouvernorat: livraison.gouvernorat,
    items: c.articles
  });
  if (!propre) return null;
  propre.source = c.canal; // gardé dans le colis pour reconnaître les commandes du robot
  return propre;
}

// Crée la commande. Utilisée par la route ci-dessus ET, dans l'option A,
// directement par le robot du webhook Meta (sans passer par Internet).
// Renvoie { statut, reponse } ; reponse.ref = numéro à donner à la cliente.
async function creerCommandeChatbot(env, ctx, commande) {
  if (!env.FIREBASE_SA) return { statut: 503, reponse: { ok: false, erreur: 'non-configure' } };

  // Même limite que le site : 1 commande par minute et par téléphone.
  let telephoneTropRapide = false;
  if (env.LIMITE_TELEPHONE) {
    const { success } = await env.LIMITE_TELEPHONE.limit({ key: 'tel:' + commande.phone });
    if (!success) telephoneTropRapide = true;
  }

  let jeton;
  try {
    jeton = await jetonGoogle(JSON.parse(env.FIREBASE_SA));
  } catch (e) {
    console.error('Chatbot : clé Google refusée :', e && e.message);
    return { statut: 503, reponse: { ok: false, erreur: 'non-configure' } };
  }

  if (telephoneTropRapide) {
    const deja = await colisExiste(jeton, commande.ref).catch(() => false);
    if (deja) return { statut: 200, reponse: { ok: true, ref: commande.ref, dejaEnregistree: true } };
    return { statut: 429, reponse: { ok: false, erreur: 'trop-de-commandes-telephone' } };
  }

  try {
    const resultat = await enregistrerAvecTransaction(jeton, commande);
    // Stock insuffisant : { ok:false, erreur:'stock', manquants:[{productId, variantId, reste}] }
    if (!resultat.ok) return { statut: 409, reponse: resultat };
    if (!resultat.dejaEnregistree) {
      ctx.waitUntil(prevenirStock(env, commande, resultat.articles).catch(e => console.log('Notification commande :', e && e.message)));
    }
    console.log('Chatbot : commande', commande.ref, 'canal', commande.source);
    return { statut: 200, reponse: { ok: true, ref: commande.ref, dejaEnregistree: !!resultat.dejaEnregistree } };
  } catch (e) {
    console.error('Chatbot : erreur commande :', e && e.message);
    return { statut: 500, reponse: { ok: false, erreur: 'serveur' } };
  }
}

/* ============================================================
   V13.0 : ce que le robot des messages lit (src/robot.js)
   ============================================================ */

// Catalogue pour le robot : articles numérotés (ordre de la référence G0001…),
// couleurs, tailles et quantité disponible, + frais de livraison.
// Lecture publique de Firestore (comme le site), gardée 60 s en mémoire du Worker.
let catalogueRobot = null; // { date, valeur }
async function lireCatalogueRobot(env) {
  if (catalogueRobot && Date.now() - catalogueRobot.date < 60000) return catalogueRobot.valeur;
  const [docs, reglages] = await Promise.all([
    fetch(`${BASE}/publicCatalog?pageSize=300`).then(r => r.ok ? r.json() : { documents: [] }).catch(() => ({ documents: [] })),
    fetch(`${BASE}/siteSettings/main`).then(r => r.ok ? r.json() : null).catch(() => null)
  ]);
  const produits = (docs.documents || []).map(d => {
    const champs = {};
    for (const [cle, val] of Object.entries(d.fields || {})) champs[cle] = depuisFirestore(val);
    champs.id = d.name.split('/').pop();
    return champs;
  }).filter(p => p.name && Array.isArray(p.variants) && p.variants.length);
  produits.sort((a, b) => String(a.ref || '').localeCompare(String(b.ref || '')) || String(a.name).localeCompare(String(b.name)));

  const articles = produits.map((p, i) => {
    const prixPromo = Number(p.promoPrix);
    const prix = Number.isFinite(prixPromo) && prixPromo > 0 ? prixPromo : Number(p.price) || 0;
    const couleurs = [];
    for (const v of p.variants) {
      if (!v || typeof v.color !== 'string' || typeof v.size !== 'string' || typeof v.id !== 'string') continue;
      let c = couleurs.find(x => x.couleur === v.color);
      if (!c) {
        const photo = Array.isArray(v.photos) && v.photos.length ? String(v.photos[0]) : (typeof v.photo === 'string' ? v.photo : '');
        c = { couleur: v.color, tailles: [], photo, photoGrande: lienPublicPhoto(photo, 800) };
        couleurs.push(c);
      }
      c.tailles.push({
        taille: v.size,
        tailleCourte: v.size.split('(')[0].trim(),
        variantId: v.id,
        dispo: Math.max(0, Math.floor(Number(v.qty) || 0)),
        maxCommande: Number(v.maxCommande) > 0 ? Math.floor(Number(v.maxCommande)) : 0
      });
    }
    return { numero: i + 1, id: p.id, nom: String(p.name), categorie: String(p.cat || ''), prix, description: String(p.description || ''), couleurs };
  });
  const valeur = { articles, frais: fraisLivraison(reglages), gouvernorats: NOMS_GOUVERNORAT };
  catalogueRobot = { date: Date.now(), valeur };
  return valeur;
}

// Adresse publique d'une photo (relais /img/ du site), pour l'envoyer à la cliente
function lienPublicPhoto(photo, largeur) {
  const m = String(photo || '').match(/^https:\/\/res\.cloudinary\.com\/([^/]+)\/image\/upload\/(.+)$/i);
  if (!m || m[1] !== CLOUD_PHOTOS || !FICHIER_PHOTO_PERMIS.test(m[2])) return '';
  return `https://rosellesite.com/img/f_auto,q_auto:good,c_limit,w_${largeur}/${m[2]}`;
}

// Petite photo de référence (400 px, WebP) pour que l'IA reconnaisse les articles.
// Passe par servirPhoto : même mémoire Cloudflare que le site, aucun coût Cloudinary en plus.
async function photoPourRobot(photo, env, ctx) {
  const lien = lienPublicPhoto(photo, 400);
  if (!lien) return null;
  const requete = new Request(lien, { headers: { 'Accept': 'image/webp' } });
  const reponse = await servirPhoto(requete, new URL(lien), env, ctx);
  if (!reponse.ok) return null;
  const type = (reponse.headers.get('Content-Type') || '').split(';')[0].trim();
  if (!['image/jpeg', 'image/png', 'image/webp'].includes(type)) return null;
  const octets = new Uint8Array(await reponse.arrayBuffer());
  let binaire = '';
  for (let i = 0; i < octets.length; i += 0x8000) binaire += String.fromCharCode.apply(null, octets.subarray(i, i + 0x8000));
  return { type, donnees: btoa(binaire) };
}
