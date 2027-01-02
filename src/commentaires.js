/* ============================================================
   V16.4 : RÉPONSE AUTOMATIQUE SOUS LES COMMENTAIRES
   ------------------------------------------------------------
   Demande d'Oussama (01/01/2027) : sous N'IMPORTE QUEL nouveau commentaire
   Instagram ou Facebook (même un « ❤️ »), écrire le même texte que la
   « Réponse automatique » des messages. Réponse PUBLIQUE, rien en privé.

   Comment : toutes les 5 minutes (wrangler.jsonc > triggers), on relit les
   derniers commentaires avec le jeton de la page et on répond aux nouveaux.
   On va les chercher nous-mêmes, car Meta ne nous prévient pas des
   commentaires Instagram tant que l'entreprise n'est pas vérifiée.

   RÉGLAGE (Cloudflare > rosellestore > Variables et secrets) :
     COMMENTAIRES_AUTO absent  = ÉTEINT, rien n'est lu ni écrit ;
     COMMENTAIRES_AUTO = test  = répond seulement aux commentaires qui
                                 contiennent le mot « testroselle » ;
     COMMENTAIRES_AUTO = oui   = répond à tous les nouveaux commentaires.

   CLÉ (V16.5) : META_COMMENTAIRES_TOKEN (secret Cloudflare), clé de
   la page Roselle avec les droits sur les commentaires (clé de page sans
   expiration, ou clé d'une personne qui gère la page). Séparée
   de META_PAGE_TOKEN (messages privés), qui n'a pas ces droits et qu'on ne
   touche pas. Sans elle, on essaie avec META_PAGE_TOKEN.

   PRUDENCE :
   - Jamais les anciens commentaires : on part de l'heure d'allumage.
   - Une seule réponse par commentaire (mémoire KV « comauto:vu: »).
   - Jamais à nos propres commentaires, ni aux réponses sous un commentaire
     (sinon le robot pourrait discuter sans fin).
   - 10 réponses au plus par passage et par réseau ; les autres suivent
     au passage d'après.
   - Si Meta refuse (trop de réponses, spam…), pause de 6 heures sur ce réseau.
   ============================================================ */

const GRAPH = 'https://graph.facebook.com/v23.0';

// Même texte que la « Réponse automatique » de Meta Business Suite
export const TEXTE_REPONSE = [
  'عسلامة بيك ومرحبا 🌹',
  'الموديلات الكل، الأسعار، المقاسات والألوان تلقاهم على الموقع: https://rosellesite.com',
  'تختاري الموديل، تعمري الفورمولار، والخلاص عند الاستلام 📦',
  'عندك سؤال؟ أكتبلنا هنا ونجاوبوك بكل فرحة 💕',
  '',
  'Bonjour et bienvenue 🌹',
  'Tous nos modèles, prix, tailles et couleurs sont sur https://rosellesite.com',
  'Choisissez votre article, remplissez le formulaire, et payez à la livraison 📦',
  'Une question ? Écrivez-nous ici, on vous répond avec plaisir 💕'
].join('\n');

// V16.6 : sur Instagram, un lien dans un commentaire n'est jamais cliquable.
// On envoie donc vers la bio (le nom du compte, lui, est cliquable).
export const TEXTE_INSTAGRAM = TEXTE_REPONSE
  .replace('على الموقع: https://rosellesite.com', 'على الموقع rosellesite.com، الرابط في البيو 👉 @ros.e.lle')
  .replace('sont sur https://rosellesite.com', 'sont sur rosellesite.com, lien en bio 👉 @ros.e.lle');

const ID_PAGE = '1386629277866486'; // page Facebook Roselle

// Les pubs n'apparaissent pas dans la liste des publications de la page :
// il faut donner leurs numéros. À compléter à chaque nouvelle pub.
const PUBS = [
  { nom: 'Jeans sans parole', instagram: '18218967652371059', facebook: '1386629277866486_122123781159515716' },
  { nom: 'Jeans avec parole', instagram: '18136674769789601', facebook: '1386629277866486_122123791935515716' },
  { nom: 'Jeans courte V3', instagram: '17911835466603264', facebook: '1386629277866486_122122128393515716' },
  { nom: 'Timeless vidéo 2', instagram: '18079931300780725', facebook: '1386629277866486_122122857435515716' },
  { nom: 'Timeless sans parole V5', instagram: '18123823186780391', facebook: '1386629277866486_122123793321515716' },
  { nom: 'Timeless sans parole V7', instagram: '18058193909811804', facebook: '1386629277866486_122124383757515716' },
  { nom: 'Timeless avec parole', instagram: '17954964678359863', facebook: '1386629277866486_122123793309515716' },
  { nom: 'Cardigan vidéo A', instagram: '17963793420296970', facebook: '1386629277866486_122124416697515716' },
  { nom: 'Cardigan vidéo B', instagram: '18085021925765549', facebook: '1386629277866486_122124416703515716' }
];

const MOT_TEST = 'testroselle';
const PUBLICATIONS_LUES = 25;                // dernières publications relues à chaque passage
const MAX_REPONSES = 10;                     // par passage et par réseau
const PAUSE_REFUS_MS = 6 * 3600 * 1000;      // Meta refuse : on attend 6 heures
const ARRET_LONG_MS = 3600 * 1000;           // éteint plus d'1 heure : on repart de maintenant
const MEMOIRE_VU_S = 90 * 86400;             // commentaire déjà répondu : gardé 90 jours
const CLE_ETAT = 'comauto:etat';

const CHAMPS_INSTAGRAM = 'comments.limit(50){id,text,timestamp,username}';
const CHAMPS_FACEBOOK = 'comments.order(reverse_chronological).filter(toplevel).limit(50){id,message,created_time,from}';

export function modeCommentaires(env) {
  const mode = String(env.COMMENTAIRES_AUTO || '').trim().toLowerCase();
  return mode === 'oui' || mode === 'test' ? mode : '';
}

/* ---------- Un passage (lancé toutes les 5 minutes) ---------- */
export async function repondreAuxCommentaires(reglages, maintenant = Date.now()) {
  const mode = modeCommentaires(reglages);
  if (!mode || !reglages.CHATBOT_ETAT) return;
  const jeton = await jetonDeLaPage(reglages);
  if (!jeton) return;
  const env = { META_PAGE_TOKEN: jeton, CHATBOT_ETAT: reglages.CHATBOT_ETAT };

  // Allumage, changement de mode ou long arrêt : les commentaires d'avant sont laissés tranquilles
  let etat = await env.CHATBOT_ETAT.get(CLE_ETAT, 'json');
  if (!etat || etat.mode !== mode || maintenant - etat.dernier > ARRET_LONG_MS) {
    etat = { mode, depuis: maintenant, pause: (etat && etat.pause) || {} };
  }
  etat.dernier = maintenant;
  await env.CHATBOT_ETAT.put(CLE_ETAT, JSON.stringify(etat));

  const page = await appel(env, '/me?fields=id,instagram_business_account{id,username}');
  if (!page.ok) return;

  let refus = false;
  for (const canal of ['instagram', 'facebook']) {
    if (maintenant < (etat.pause[canal] || 0)) continue;
    const commentaires = canal === 'instagram' ? await lireInstagram(env, page.d) : await lireFacebook(env, page.d);
    if (mode === 'test') console.log('Commentaires : lus', canal, commentaires.length);
    const ok = await repondre(env, canal, commentaires, etat, mode);
    if (!ok) { etat.pause[canal] = maintenant + PAUSE_REFUS_MS; refus = true; }
  }
  if (refus) await env.CHATBOT_ETAT.put(CLE_ETAT, JSON.stringify(etat));
}

// V16.5 : clé de la page utilisée telle quelle ; clé d'une personne échangée contre
// le jeton de la page (jamais écrit dans les journaux)
async function jetonDeLaPage(reglages) {
  if (!reglages.META_COMMENTAIRES_TOKEN) return reglages.META_PAGE_TOKEN || '';
  const jeton = reglages.META_COMMENTAIRES_TOKEN.trim();
  const qui = await appel({ META_PAGE_TOKEN: jeton }, '/me?fields=id');
  if (!qui.ok) return '';
  if (String(qui.d.id) === ID_PAGE) return jeton;
  const r = await appel({ META_PAGE_TOKEN: jeton }, `/${ID_PAGE}?fields=access_token`);
  if (r.ok && !r.d.access_token) console.error('Commentaires : la clé ne donne pas accès à la page');
  return (r.ok && r.d.access_token) || '';
}

/* ---------- Lecture : commentaires au même format pour les 2 réseaux ---------- */
async function lireInstagram(env, page) {
  const compte = page.instagram_business_account;
  if (!compte) { console.error('Commentaires : compte Instagram introuvable'); return []; }
  const liste = await lireCommentaires(env, `/${compte.id}/media?limit=${PUBLICATIONS_LUES}&fields=id,${CHAMPS_INSTAGRAM}`, 'instagram', CHAMPS_INSTAGRAM);
  return liste.map(c => ({
    id: String(c.id), texte: c.text || '', heure: Date.parse(c.timestamp), deNous: !!c.username && c.username === compte.username
  }));
}

async function lireFacebook(env, page) {
  const liste = await lireCommentaires(env, `/me/posts?limit=${PUBLICATIONS_LUES}&fields=id,${CHAMPS_FACEBOOK}`, 'facebook', CHAMPS_FACEBOOK);
  return liste.map(c => ({
    id: String(c.id), texte: c.message || '', heure: Date.parse(c.created_time), deNous: !!c.from && String(c.from.id) === String(page.id)
  }));
}

// Publications de la page + pubs → tous leurs commentaires, sans doublon
async function lireCommentaires(env, chemin, canal, champs) {
  const reponses = await Promise.all([
    appel(env, chemin),
    ...PUBS.map(p => appel(env, `/${p[canal]}?fields=id,${champs}`))
  ]);
  const publications = [];
  if (reponses[0].ok) publications.push(...(reponses[0].d.data || []));
  for (const r of reponses.slice(1)) if (r.ok) publications.push(r.d);
  const parId = new Map();
  for (const p of publications) {
    for (const c of ((p.comments && p.comments.data) || [])) parId.set(String(c.id), c);
  }
  return [...parId.values()];
}

/* ---------- Réponses. Renvoie false si Meta a refusé (→ pause) ---------- */
async function repondre(env, canal, commentaires, etat, mode) {
  const nouveaux = commentaires
    .filter(c => /^[0-9_]{1,60}$/.test(c.id) && !c.deNous && c.heure >= etat.depuis)
    .filter(c => mode === 'oui' || c.texte.toLowerCase().includes(MOT_TEST))
    .sort((a, b) => a.heure - b.heure); // la plus ancienne d'abord

  let envoyees = 0;
  for (const c of nouveaux) {
    if (envoyees >= MAX_REPONSES) break;
    const cle = 'comauto:vu:' + c.id;
    if (await env.CHATBOT_ETAT.get(cle)) continue;
    // Noté AVANT l'envoi : en cas de coupure, mieux vaut une réponse en moins qu'une en double
    await env.CHATBOT_ETAT.put(cle, '1', { expirationTtl: MEMOIRE_VU_S });
    const r = await appel(env, canal === 'facebook' ? `/${c.id}/comments` : `/${c.id}/replies`,
      { message: canal === 'facebook' ? TEXTE_REPONSE : TEXTE_INSTAGRAM });
    if (r.ok) { envoyees++; continue; }
    // Commentaire effacé entre-temps (code 100) : on passe au suivant, sans pause
    if (r.code === 100) continue;
    if (r.code) await env.CHATBOT_ETAT.delete(cle); // refus net de Meta : on réessaiera après la pause
    return false;
  }
  if (envoyees) console.log('Commentaires : réponses envoyées', canal, envoyees);
  return true;
}

/* ---------- Appel à Meta : { ok, d } ou { ok: false, code } ---------- */
async function appel(env, chemin, corps) {
  try {
    const r = await fetch(GRAPH + chemin, {
      method: corps ? 'POST' : 'GET',
      headers: { 'Authorization': 'Bearer ' + env.META_PAGE_TOKEN, 'Content-Type': 'application/json' },
      body: corps ? JSON.stringify(corps) : undefined,
      signal: AbortSignal.timeout(15000)
    });
    const d = await r.json().catch(() => ({}));
    if (r.ok) return { ok: true, d };
    const e = d.error || {};
    console.error('Commentaires : Meta a refusé', chemin.split('?')[0], r.status, e.code, e.error_subcode, String(e.message || '').slice(0, 200));
    return { ok: false, code: e.code || 0 };
  } catch (e) {
    console.error('Commentaires : Meta injoignable', e && e.message);
    return { ok: false, code: 0 };
  }
}
