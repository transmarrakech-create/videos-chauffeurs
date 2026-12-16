/* Envoi d'une vidéo par morceaux vers l'application web du dépôt (../apps-script/Code.js).
 * Un seul fichier pour la page (navigateur du chauffeur) et pour l'essai sur le PC
 * (Node 18+, essai/tester-envoi.mjs) : on teste exactement le code qui sera en ligne.
 *
 * Après une coupure (réseau mobile, écran éteint), on ne renvoie pas à l'aveugle :
 * on demande à Drive (action « etat ») jusqu'où il a reçu, et on reprend de là.
 */
(function (racine) {
  'use strict';
  var PAUSES = [2000, 4000, 8000, 15000, 30000, 30000, 60000, 60000, 60000, 60000];

  function attendre(ms) { return new Promise(function (ok) { setTimeout(ok, ms); }); }

  function enBase64(tampon) {
    if (typeof Buffer !== 'undefined') return Buffer.from(tampon).toString('base64');
    var octets = new Uint8Array(tampon), morceaux = [], PAS = 0x8000;
    for (var i = 0; i < octets.length; i += PAS) {
      morceaux.push(String.fromCharCode.apply(null, octets.subarray(i, i + PAS)));
    }
    return btoa(morceaux.join(''));
  }

  async function appeler(adresse, corps) {
    var r = await fetch(adresse, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' }, // requête simple : pas de pré-vol CORS vers Apps Script
      body: JSON.stringify(corps)
    });
    if (!r.ok) throw new Error('le serveur répond ' + r.status);
    var j = await r.json();
    if (!j || j.ok !== true) {
      var e = new Error((j && j.erreur) || 'refus du serveur');
      e.definitif = !!(j && j.definitif);
      throw e;
    }
    return j;
  }

  // Réessaie fn après une erreur passagère, avec des pauses croissantes.
  async function avecReprises(fn, o) {
    for (var i = 0; ; i++) {
      try { return await fn(); } catch (e) {
        if (e.definitif || i >= PAUSES.length) throw e;
        if (o.surEtat) o.surEtat('Connexion perdue, nouvel essai dans ' + Math.round(PAUSES[i] / 1000) + ' s');
        await attendre(PAUSES[i]);
      }
    }
  }

  /**
   * fichier : File (navigateur) ou tout objet { name, size, type, slice(a, b) -> Blob }.
   * o : { adresse, cle, prenom, appareil, surProgres(envoye, total), surEtat(texte) }.
   * Rend { id, nom, taille, md5 } du fichier créé dans Drive.
   */
  async function envoyerVideo(fichier, o) {
    var total = fichier.size;
    var base = { c: o.cle };
    var depart = await avecReprises(function () {
      return appeler(o.adresse, Object.assign({ action: 'debut', prenom: o.prenom, nom: fichier.name, taille: total, type: fichier.type || '', appareil: o.appareil || '' }, base));
    }, o);
    var id = depart.id, pas = depart.morceau, position = 0, echecs = 0;
    if (o.surProgres) o.surProgres(0, total);

    for (;;) {
      var tranche = fichier.slice(position, Math.min(position + pas, total));
      var donnees = enBase64(await tranche.arrayBuffer());
      var r = null;
      try {
        r = await appeler(o.adresse, Object.assign({ action: 'morceau', id: id, debut: position, donnees: donnees }, base));
      } catch (e) {
        if (e.definitif) throw e;
        while (!r) {
          if (echecs >= PAUSES.length) throw e;
          if (o.surEtat) o.surEtat('Connexion perdue, nouvel essai dans ' + Math.round(PAUSES[echecs] / 1000) + ' s');
          await attendre(PAUSES[echecs++]);
          try {
            r = await appeler(o.adresse, Object.assign({ action: 'etat', id: id }, base));
          } catch (e2) { if (e2.definitif) throw e2; }
        }
        if (o.surEtat) o.surEtat('');
      }
      if (r.termine) {
        if (o.surProgres) o.surProgres(total, total);
        return r.fichier;
      }
      if (r.suivant > position) echecs = 0;
      position = r.suivant;
      if (o.surProgres) o.surProgres(position, total);
    }
  }

  racine.EnvoiVideo = { envoyerVideo: envoyerVideo };
})(typeof window !== 'undefined' ? window : globalThis);
