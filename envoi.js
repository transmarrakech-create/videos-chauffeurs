/* Envoi d'une vidéo par morceaux vers le dépôt (../apps-script/Code.js).
 * Un seul fichier pour la page (navigateur du chauffeur) et pour les essais sur le PC
 * (Node 18+, essai/) : on teste exactement le code qui sera en ligne.
 *
 * Deux chemins :
 *  - DIRECT (normal, 16/12/2026) : le script ouvre l'envoi reprenable de Drive pour
 *    l'origine de la page et rend son adresse ; la page y pousse la vidéo elle-même,
 *    par morceaux de 8 Mo, sans encodage. Le script ne reçoit qu'à environ 2 Mbit/s,
 *    Drive en direct va à la vitesse du téléphone (essai : 9 Mo en 7 s au lieu de 63).
 *  - RELAIS (secours) : chaque morceau passe par le script, encodé en base64.
 * Après une coupure, une pause ou à la fin, on demande au script (action « etat ») où
 * en est Drive, et on reprend de là : jamais de renvoi à l'aveugle.
 *
 * Pause et annulation : new EnvoiVideo.Controle(), passé dans o.controle. La pause
 * coupe le morceau en cours ; la reprise repart de ce que Drive a gardé. L'annulation
 * abandonne l'envoi : un envoi Drive inachevé ne crée aucun fichier.
 */
(function (racine) {
  'use strict';
  var PAUSES = [2000, 4000, 8000, 15000, 30000, 30000, 60000, 60000, 60000, 60000];
  var MORCEAU_DIRECT = 8 * 1024 * 1024; // multiple de 256 Ko

  function Controle() { this.pause = false; this.annule = false; this._reveil = null; this._abandon = null; }
  Controle.prototype.mettreEnPause = function () { this.pause = true; if (this._abandon) this._abandon.abort(); };
  Controle.prototype.reprendre = function () { this.pause = false; this._reveiller(); };
  Controle.prototype.annuler = function () { this.annule = true; this.pause = false; if (this._abandon) this._abandon.abort(); this._reveiller(); };
  Controle.prototype._reveiller = function () { var r = this._reveil; this._reveil = null; if (r) r(); };
  Controle.prototype._signal = function () {
    this._abandon = typeof AbortController !== 'undefined' ? new AbortController() : null;
    return this._abandon ? this._abandon.signal : undefined;
  };

  function erreur(message, definitif) { var e = new Error(message); e.definitif = !!definitif; return e; }
  function annulation() { var e = erreur('envoi annulé', true); e.annule = true; return e; }

  // Attente interrompue par une annulation (ou une reprise, quand on attend la fin d'une pause).
  function attendre(ms, ctl) {
    return new Promise(function (ok) {
      var t = setTimeout(fin, ms);
      function fin() { clearTimeout(t); if (ctl) ctl._reveil = null; ok(); }
      if (ctl) ctl._reveil = fin;
    });
  }

  // Rend true si on sort d'une pause (il faut alors se resynchroniser sur Drive).
  async function attendreReprise(ctl, o) {
    if (!ctl) return false;
    var etaitEnPause = false;
    while (ctl.pause && !ctl.annule) {
      etaitEnPause = true;
      if (o.surEtat) o.surEtat('En pause');
      await new Promise(function (ok) { ctl._reveil = ok; });
    }
    if (ctl.annule) throw annulation();
    return etaitEnPause;
  }

  function enBase64(tampon) {
    if (typeof Buffer !== 'undefined') return Buffer.from(tampon).toString('base64');
    var octets = new Uint8Array(tampon), morceaux = [], PAS = 0x8000;
    for (var i = 0; i < octets.length; i += PAS) morceaux.push(String.fromCharCode.apply(null, octets.subarray(i, i + PAS)));
    return btoa(morceaux.join(''));
  }

  async function appeler(adresse, corps, ctl) {
    var r = await fetch(adresse, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' }, // requête simple : pas de pré-vol CORS vers Apps Script
      body: JSON.stringify(corps),
      signal: ctl ? ctl._signal() : undefined
    });
    if (!r.ok) throw erreur('le serveur répond ' + r.status);
    var j = await r.json();
    if (!j || j.ok !== true) throw erreur((j && j.erreur) || 'refus du serveur', j && j.definitif);
    return j;
  }

  // Appel au script, réessayé après une erreur passagère, pauses et annulation respectées.
  async function appelSur(o, corps) {
    var ctl = o.controle;
    for (var i = 0; ; i++) {
      await attendreReprise(ctl, o);
      try { return await appeler(o.adresse, corps, ctl); } catch (e) {
        if (ctl && ctl.annule) throw annulation();
        if (ctl && ctl.pause) { i--; continue; }
        if (e.definitif || i >= PAUSES.length) throw e;
        if (o.surEtat) o.surEtat('Connexion perdue, nouvel essai dans ' + Math.round(PAUSES[i] / 1000) + ' s');
        await attendre(PAUSES[i], ctl);
      }
    }
  }

  /**
   * fichier : File (navigateur) ou tout objet { name, size, type, slice(a, b) -> Blob }.
   * o : { adresse, cle, prenom, appareil, origine, controle, surProgres(envoye, total), surEtat(texte) }.
   * Rend { id, nom, taille, md5 } du fichier créé dans Drive.
   */
  async function envoyerVideo(fichier, o) {
    var total = fichier.size, ctl = o.controle;
    var origine = o.origine !== undefined ? o.origine : (typeof location !== 'undefined' ? location.origin : '');
    var depart = await appelSur(o, { action: 'debut', c: o.cle, prenom: o.prenom, nom: fichier.name, taille: total, type: fichier.type || '', appareil: o.appareil || '', origine: origine });
    var id = depart.id, position = 0, echecs = 0, r;
    var etat = function () { return appelSur(o, { action: 'etat', c: o.cle, id: id }); };
    var progres = function () { if (o.surProgres) o.surProgres(position, total); };
    progres();

    for (;;) {
      if (await attendreReprise(ctl, o)) {
        r = await etat();
        if (r.termine) break;
        position = r.suivant; progres();
        if (o.surEtat) o.surEtat('');
      }
      var fin, rep = null;

      if (depart.adresse) {
        // DIRECT : la vidéo va du téléphone à Drive.
        fin = Math.min(position + MORCEAU_DIRECT, total);
        try {
          rep = await fetch(depart.adresse, {
            method: 'PUT',
            headers: { 'Content-Range': 'bytes ' + position + '-' + (fin - 1) + '/' + total },
            body: fichier.slice(position, fin),
            signal: ctl ? ctl._signal() : undefined
          });
        } catch (e) {
          if (ctl && ctl.annule) throw annulation();
          if (ctl && ctl.pause) continue;
        }
        if (rep && rep.status === 308) {
          var m = /bytes=0-(\d+)/.exec(rep.headers.get('Range') || '');
          var suivant = m ? Number(m[1]) + 1 : 0;
          if (suivant > position) echecs = 0;
          position = suivant; progres();
          continue;
        }
        if (rep && (rep.status === 200 || rep.status === 201)) { r = await etat(); if (r.termine) break; position = r.suivant; continue; }
        if (rep && (rep.status === 404 || rep.status === 410)) throw erreur('envoi expiré, renvoyez la vidéo', true);
      } else {
        // RELAIS : le morceau passe par le script.
        fin = Math.min(position + depart.morceau, total);
        var donnees = enBase64(await fichier.slice(position, fin).arrayBuffer());
        try {
          r = await appeler(o.adresse, { action: 'morceau', c: o.cle, id: id, debut: position, donnees: donnees }, ctl);
          if (r.termine) break;
          if (r.suivant > position) echecs = 0;
          position = r.suivant; progres();
          continue;
        } catch (e) {
          if (ctl && ctl.annule) throw annulation();
          if (ctl && ctl.pause) continue;
          if (e.definitif) throw e;
        }
      }

      // Coupure ou réponse inattendue : pause croissante, puis on demande à Drive où il en est.
      if (echecs >= PAUSES.length) throw erreur('connexion impossible, réessayez plus tard');
      if (o.surEtat) o.surEtat('Connexion perdue, nouvel essai dans ' + Math.round(PAUSES[echecs] / 1000) + ' s');
      await attendre(PAUSES[echecs++], ctl);
      if (ctl && ctl.annule) throw annulation();
      r = await etat();
      if (r.termine) break;
      position = r.suivant; progres();
      if (o.surEtat) o.surEtat('');
    }
    position = total; progres();
    return r.fichier;
  }

  racine.EnvoiVideo = { envoyerVideo: envoyerVideo, Controle: Controle };
})(typeof window !== 'undefined' ? window : globalThis);
