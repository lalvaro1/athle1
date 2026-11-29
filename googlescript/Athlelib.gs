/**
 * Bibliothèque athle.fr (calendrier, club, épreuves) — Google Apps Script.
 */

var ATHLE_SITE = 'https://www.athle.fr';
var ATHLE_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

function athleFetchHtml(url) {
  var response = UrlFetchApp.fetch(url, {
    muteHttpExceptions: true,
    headers: {
      'User-Agent': ATHLE_UA,
      Accept: 'text/html,application/xhtml+xml',
      'Accept-Language': 'fr-FR,fr;q=0.9',
    },
  });
  var code = response.getResponseCode();
  if (code >= 400) {
    throw new Error('HTTP ' + code + ' — ' + url);
  }
  var text = response.getContentText('UTF-8');
  if (text.length < 500 && text.indexOf('supprimée') !== -1) {
    throw new Error('Page athle.fr refusée (User-Agent ?)');
  }
  return text;
}

/** Fetch tolérant (null si HTTP erreur / page vide) — pour le Live AJAX fragile. */
function athleFetchHtmlSoft(url) {
  var response = UrlFetchApp.fetch(url, {
    muteHttpExceptions: true,
    headers: {
      'User-Agent': ATHLE_UA,
      Accept: 'text/html,application/xhtml+xml,*/*;q=0.8',
      'Accept-Language': 'fr-FR,fr;q=0.9',
      'X-Requested-With': 'XMLHttpRequest',
      Referer: ATHLE_SITE + '/direct/',
    },
  });
  var code = response.getResponseCode();
  if (code >= 400) return null;
  var text = response.getContentText('UTF-8');
  if (!text || text.length < 200) return null;
  if (/Erreur d['’]ex[ée]cution/i.test(text) && text.indexOf('frmepreuve=') === -1) {
    return null;
  }
  return text;
}

/**
 * Fetch avec retries (calendrier athle.fr renvoie parfois HTTP 500).
 * @return {string|null}
 */
function athleFetchHtmlRetry(url, maxAttempts) {
  maxAttempts = maxAttempts || 3;
  for (var attempt = 1; attempt <= maxAttempts; attempt++) {
    var response = UrlFetchApp.fetch(url, {
      muteHttpExceptions: true,
      headers: {
        'User-Agent': ATHLE_UA,
        Accept: 'text/html,application/xhtml+xml',
        'Accept-Language': 'fr-FR,fr;q=0.9',
      },
    });
    var code = response.getResponseCode();
    var text = response.getContentText('UTF-8');
    var looksError =
      !text ||
      text.length < 800 ||
      /Erreur d['’]ex[ée]cution/i.test(text) ||
      (text.length < 2000 && /erreur du serveur/i.test(text));
    if (code < 400 && !looksError) return text;
    Logger.log(
      '  fetch tentative %s/%s → HTTP %s (%s octets) — %s',
      attempt,
      maxAttempts,
      code,
      text ? text.length : 0,
      url,
    );
    if (attempt < maxAttempts) Utilities.sleep(1500 * attempt);
  }
  return null;
}

function athleStripHtml(s) {
  return String(s)
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&gt;/g, '>')
    .replace(/&lt;/g, '<')
    .replace(/\s+/g, ' ')
    .trim();
}

function athleRemoveAccents(str) {
  return String(str)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
}

function athleNormalizeClubName(name) {
  return athleRemoveAccents(name)
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function athleClubNamesMatch(foundName, query) {
  var a = athleNormalizeClubName(foundName);
  var b = athleNormalizeClubName(query);
  if (!a || !b) return false;
  if (a === b || a.indexOf(b) !== -1 || b.indexOf(a) !== -1) return true;
  var bTokens = b.split(' ').filter(function (t) {
    return t.length > 2;
  });
  for (var i = 0; i < bTokens.length; i++) {
    if (a.indexOf(bTokens[i]) === -1) return false;
  }
  return bTokens.length > 0;
}

function athleBuildCalendarUrl(date) {
  var q = [
    'frmbase=calendrier',
    'frmdate_a1=' + date.getFullYear(),
    'frmdate_a2=' + date.getFullYear(),
    'frmdate_m1=' + (date.getMonth() + 1),
    'frmdate_m2=' + (date.getMonth() + 1),
    'frmdate_j1=' + date.getDate(),
    'frmdate_j2=' + date.getDate(),
    'frmespace=0',
    'frmligue=',
    'frmmode=1',
  ];
  return ATHLE_SITE + '/bases/liste.aspx?' + q.join('&');
}

function athleBuildResultsUrl(competitionId, params) {
  params = params || {};
  var q = [
    'frmbase=resultats',
    'frmmode=1',
    'frmespace=0',
    'frmcompetition=' + encodeURIComponent(String(competitionId)),
  ];
  if (params.frmclub) q.push('frmclub=' + encodeURIComponent(String(params.frmclub)));
  if (params.frmepreuve) q.push('frmepreuve=' + encodeURIComponent(params.frmepreuve));
  if (params.frmposition != null) q.push('frmposition=' + String(params.frmposition));
  return ATHLE_SITE + '/bases/liste.aspx?' + q.join('&');
}

function athleParseCalendarListHtml(html) {
  var rows = [];
  var trRe = /<tr class="(?!detail-row)[^"]*">([\s\S]*?)<\/tr>/gi;
  var trMatch;
  while ((trMatch = trRe.exec(html)) !== null) {
    var chunk = trMatch[1];
    var tds = [];
    var tdRe = /<td[^>]*>([\s\S]*?)<\/td>/gi;
    var tdMatch;
    while ((tdMatch = tdRe.exec(chunk)) !== null) {
      tds.push(tdMatch[1]);
    }
    if (tds.length < 6) continue;
    // Ancien format `/competitions/123` ou fiche actuelle `/competitions/slug/123`.
    var fichePathMatch = chunk.match(/href="(\/competitions\/[^"]+\/\d+)"/i);
    if (!fichePathMatch) {
      fichePathMatch = chunk.match(/href="(\/competitions\/\d+)"/i);
    }
    var ficheId = null;
    var fichePath = null;
    if (fichePathMatch) {
      fichePath = fichePathMatch[1];
      var idMatch = fichePath.match(/\/(\d+)$/);
      ficheId = idMatch ? idMatch[1] : null;
    }
    var resultsMatch = chunk.match(/frmbase=resultats[^"]*frmcompetition=(\d+)/i);
    var placeHtml = tds[2] || '';
    var departmentMatch = placeHtml.match(/frmdepartement=(\d{2,3})/i);
    var ligueMatch = placeHtml.match(/frmligue=([^"&]+)/i);
    rows.push({
      dateLabel: athleStripHtml(tds[0]),
      label: athleStripHtml(tds[1]),
      place: athleStripHtml(tds[2]),
      type: athleStripHtml(tds[3]),
      level: athleStripHtml(tds[4]),
      department: departmentMatch ? departmentMatch[1] : null,
      ligue: ligueMatch ? decodeURIComponent(ligueMatch[1]) : null,
      ficheId: ficheId,
      fichePath: fichePath,
      resultsId: resultsMatch ? resultsMatch[1] : null,
    });
  }
  return rows;
}

/**
 * Lit la fiche athle.fr d’une compétition (métadonnées + lien horaires/PDF).
 * @param {string} fichePathOrId ex. "/competitions/slug/350462" ou "350462"
 */
function athleFetchCompetitionFicheMeta(fichePathOrId) {
  var path = String(fichePathOrId || '').trim();
  if (!path) return null;
  if (/^\d+$/.test(path)) path = '/competitions/' + path;
  if (path.indexOf('http') !== 0) {
    if (path.charAt(0) !== '/') path = '/' + path;
    path = ATHLE_SITE + path;
  }
  var html = athleFetchHtml(path);
  var live = athleParseLiveMetaFromFicheHtml(html);
  return {
    ficheUrl: path,
    scheduleUrl: athleParseScheduleUrlFromFicheHtml(html),
    liveUrl: live.liveUrl,
    liveId: live.liveId,
    notes: athleParseCompetitionFicheNotes(html),
  };
}

/** Lien « START-LISTS / Live » sur la fiche (ex. /direct/324680). */
function athleParseLiveMetaFromFicheHtml(html) {
  var m =
    String(html || '').match(
      /href="((?:https?:\/\/(?:www\.)?athle\.fr)?\/direct\/(\d+))"/i,
    ) ||
    String(html || '').match(/(https?:\/\/(?:www\.)?athle\.fr\/direct\/(\d+))/i);
  if (!m) return { liveUrl: null, liveId: null };
  return {
    liveUrl: athleAbsoluteUrl(m[1]),
    liveId: m[2],
  };
}

/**
 * URL AJAX du tableau Live.
 * Ne pas encoder les `/` de la date (`28/11/2026`) : `%2F` fait planter athle.fr.
 */
function athleBuildDirectAjaxUrl(liveId, liveDate) {
  var datePart = String(liveDate || '').replace(/\s+/g, '');
  return (
    ATHLE_SITE +
    '/ajax/direct.aspx?mode=0&competition=' +
    encodeURIComponent(String(liveId)) +
    '&competition2=&date=' +
    datePart +
    '&frmepreuve=&tri=0&display=0&reactions=0'
  );
}

/**
 * Récupère le HTML du tableau Live (essaie date ciblée puis sans filtre).
 * @return {{html:string, liveDateUsed:string|null}|null}
 */
function athleFetchLiveTimetableHtml(liveId, liveDate) {
  var candidates = [];
  if (liveDate) candidates.push(String(liveDate));
  candidates.push('');
  for (var i = 0; i < candidates.length; i++) {
    var url = athleBuildDirectAjaxUrl(liveId, candidates[i]);
    var html = athleFetchHtmlSoft(url);
    if (html && /frmepreuve=/i.test(html)) {
      return { html: html, liveDateUsed: candidates[i] || null };
    }
    Logger.log('  Live ajax KO (%s) — %s', candidates[i] || 'sans date', url);
  }
  return null;
}

/** `2026-11-28` → `28/11/2026` (paramètre date du Live athle.fr). */
function athleIsoToLiveDate(isoDate) {
  var parts = String(isoDate || '').split('-');
  if (parts.length !== 3) return '';
  return parts[2] + '/' + parts[1] + '/' + parts[0];
}

/**
 * Si le calendrier indique une plage (ex. « 28-29 novembre »),
 * renvoie l’index de journée pour `isoDate` (1, 2, …).
 * @return {{dayIndex:number, dayCount:number, liveDate:string}|null}
 */
function athleMultiDayInfo(isoDate, dateLabel, refYear) {
  var parsed = athleParseFrenchDateLabel(dateLabel, refYear);
  if (!parsed || parsed.dayStart === parsed.dayEnd) return null;
  var parts = String(isoDate || '').split('-');
  if (parts.length !== 3) return null;
  var ty = Number(parts[0]);
  var tm = Number(parts[1]);
  var td = Number(parts[2]);
  if (parsed.year !== ty || parsed.month !== tm) return null;
  if (td < parsed.dayStart || td > parsed.dayEnd) return null;
  return {
    dayIndex: td - parsed.dayStart + 1,
    dayCount: parsed.dayEnd - parsed.dayStart + 1,
    liveDate: athleIsoToLiveDate(isoDate),
  };
}

/**
 * Toutes les dates ISO d’une plage calendrier multi-jours.
 * @return {string[]|null}
 */
function athleExpandMultiDayIsoDates(dateLabel, refYear) {
  var parsed = athleParseFrenchDateLabel(dateLabel, refYear);
  if (!parsed || parsed.dayStart === parsed.dayEnd) return null;
  var out = [];
  for (var d = parsed.dayStart; d <= parsed.dayEnd; d++) {
    out.push(
      String(parsed.year) +
        '-' +
        ('0' + parsed.month).slice(-2) +
        '-' +
        ('0' + d).slice(-2),
    );
  }
  return out.length ? out : null;
}

function athleLabelWithJournee(label, dayIndex) {
  var base = String(label || '')
    .replace(/\s*[—–-]\s*journée\s+\d+\s*$/i, '')
    .trim();
  if (!dayIndex) return base;
  return base + ' — journée ' + dayIndex;
}

/** Date participant athle (« 28/11 ») ↔ jour ISO. */
function athleParticipantMatchesIsoDate(dateLabel, isoDate) {
  if (!dateLabel || !isoDate) return true;
  var m = String(dateLabel).match(/(\d{1,2})\s*[\/.\-]\s*(\d{1,2})/);
  if (!m) return true;
  var parts = String(isoDate).split('-');
  if (parts.length !== 3) return true;
  return Number(m[1]) === Number(parts[2]) && Number(m[2]) === Number(parts[1]);
}

/**
 * La page Direct d’une épreuve correspond-elle à `liveDate` (`28/11/2026`) ?
 * Utile quand l’AJAX Live ignore le filtre date.
 */
function athleDirectEpreuveMatchesLiveDate(html, liveDate) {
  if (!liveDate) return true;
  var m = String(liveDate).match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (!m) return true;
  var day = Number(m[1]);
  var month = Number(m[2]);
  var monthNames = [
    '',
    'janvier',
    'fevrier',
    'mars',
    'avril',
    'mai',
    'juin',
    'juillet',
    'aout',
    'septembre',
    'octobre',
    'novembre',
    'decembre',
  ];
  var hay = athleRemoveAccents(String(html || '')).toLowerCase();
  var name = monthNames[month];
  if (name && new RegExp('\\b' + day + '\\s+' + name + '\\b').test(hay)) return true;
  if (
    new RegExp(
      '\\b' + day + '\\s*[\\/.-]\\s*0?' + month + '\\s*[\\/.-]\\s*(?:\\d{2})?' + String(m[3]).slice(-2),
    ).test(hay)
  ) {
    return true;
  }
  // En-tête type « 28/11/26 »
  if (
    new RegExp('\\b' + day + '\\s*[\\/.-]\\s*0?' + month + '\\s*[\\/.-]\\s*' + String(m[3]).slice(-2) + '\\b').test(
      hay,
    )
  ) {
    return true;
  }
  return false;
}

/**
 * @param {string} liveId
 * @param {string} epreuveId
 * @param {number=} mode 1 = start-list, 2 = résultats officiels Live
 */
function athleBuildDirectEpreuveUrl(liveId, epreuveId, mode) {
  var frmmode = mode == null ? 1 : Number(mode);
  if (frmmode !== 2) frmmode = 1;
  return (
    ATHLE_SITE +
    '/bases/liste.aspx?frmbase=directs&frmmode=' +
    frmmode +
    '&frmcompetition=' +
    encodeURIComponent(String(liveId)) +
    '&frmepreuve=' +
    encodeURIComponent(String(epreuveId))
  );
}

/** Horaires + UUID + statut (Liste / Officiel) depuis le tableau Live. */
function athleParseLiveTimetableHtml(html) {
  var events = [];
  var trRe = /<tr([^>]*)>([\s\S]*?)<\/tr>/gi;
  var trMatch;
  while ((trMatch = trRe.exec(html)) !== null) {
    var attrs = trMatch[1] || '';
    var body = trMatch[2] || '';
    if (/detail-row/i.test(attrs) || /table-mobile-block/i.test(attrs)) continue;
    if (body.indexOf('frmepreuve=') === -1) continue;
    var eidMatch = body.match(/frmepreuve=([0-9a-f-]+)/i);
    if (!eidMatch) continue;
    var timeMatch = body.match(/button-LiveELH[^>]*>([^<]+)/i);
    var modeMatch = body.match(/frmmode=(\d+)/i);
    var statusMatch = body.match(
      /button-LiveStatut[\s\S]*?<div>([^<]+)<\/div>/i,
    );
    var status = statusMatch ? athleStripHtml(statusMatch[1]).toLowerCase() : '';
    var mode = modeMatch ? Number(modeMatch[1]) : 1;
    // Bouton vert « Officiel » → résultats (frmmode=2).
    if (/officiel|r[ée]sultat/i.test(status)) mode = 2;
    else if (mode !== 2) mode = 1;
    var tds = [];
    var tdRe = /<td[^>]*>([\s\S]*?)<\/td>/gi;
    var tdMatch;
    while ((tdMatch = tdRe.exec(body)) !== null) {
      tds.push(athleStripHtml(tdMatch[1]));
    }
    // time | cat | épreuve | série | …
    var category = tds[1] || null;
    var epreuveName = tds[2] || null;
    var series = tds[3] || null;
    if (!epreuveName) continue;
    events.push({
      epreuveId: eidMatch[1],
      time: timeMatch ? athleStripHtml(timeMatch[1]) : tds[0] || null,
      category: category,
      epreuveName: epreuveName,
      series: series,
      status: status || null,
      mode: mode,
    });
  }
  return events;
}

/** Athlètes du club dans une liste de départ Direct (`trlive`, frmmode=1). */
function athleParseDirectStartListClubAthletes(html, clubName) {
  var rows = [];
  var trRe = /<tr[^>]*class="[^"]*trlive[^"]*"[^>]*>([\s\S]*?)<\/tr>/gi;
  var trMatch;
  while ((trMatch = trRe.exec(html)) !== null) {
    var chunk = trMatch[1];
    var athleteMatch = chunk.match(/\/athletes\/(\d+)/i);
    var tds = [];
    var tdRe = /<td[^>]*>([\s\S]*?)<\/td>/gi;
    var tdMatch;
    while ((tdMatch = tdRe.exec(chunk)) !== null) {
      tds.push(athleStripHtml(tdMatch[1]));
    }
    // ordre | ? | nom | cat | club | dept | ligue | SB | PB
    // SB/PB ne sont pas des chronos de course.
    if (tds.length < 5) continue;
    var rowClub = tds[4] || '';
    if (!athleClubNamesMatch(rowClub, clubName)) continue;
    var athleteName = tds[2] || null;
    if (!athleteName) continue;
    rows.push({
      athleteId: athleteMatch ? athleteMatch[1] : null,
      athleteName: athleteName,
      category: tds[3] || null,
      clubName: rowClub,
      performance: null,
      place: null,
    });
  }
  return rows;
}

/** Athlètes du club dans les résultats Live officiels (`trlive`, frmmode=2). */
function athleParseDirectOfficialResultsClubAthletes(html, clubName) {
  var rows = [];
  var trRe = /<tr[^>]*class="[^"]*trlive[^"]*"[^>]*>([\s\S]*?)<\/tr>/gi;
  var trMatch;
  while ((trMatch = trRe.exec(html)) !== null) {
    var chunk = trMatch[1];
    var athleteMatch = chunk.match(/\/athletes\/(\d+)/i);
    var tds = [];
    var tdRe = /<td[^>]*>([\s\S]*?)<\/td>/gi;
    var tdMatch;
    while ((tdMatch = tdRe.exec(chunk)) !== null) {
      tds.push(athleStripHtml(tdMatch[1]));
    }
    // Pl. | Perf | … | Athlète | Infos | Club | Dept | Ligue | Pts | Ordre
    if (tds.length < 12) continue;
    var athleteName = tds[9] || null;
    var rowClub = tds[11] || '';
    if (!athleteName || !athleClubNamesMatch(rowClub, clubName)) continue;
    var perf = tds[1] || null;
    if (perf === '&nbsp;' || perf === '') perf = null;
    rows.push({
      athleteId: athleteMatch ? athleteMatch[1] : null,
      athleteName: athleteName,
      category: tds[10] || null,
      clubName: rowClub,
      performance: perf,
      place: tds[0] || null,
    });
  }
  return rows;
}

/**
 * Planning club depuis le Live (start-lists + résultats « Officiel »).
 * @param {string=} liveDate filtre journée Live `JJ/MM/AAAA` (compétitions multi-jours)
 * @return {Object} même forme que athleGetClubEpreuvesInCompetition
 */
function athleGetClubEpreuvesFromLive(liveId, clubName, knownClub, liveDate) {
  var id = String(liveId || '').trim();
  if (!id) throw new Error('liveId manquant');
  var club =
    knownClub && (knownClub.id || knownClub.name)
      ? knownClub
      : {
          id: String((ATHLE_CONFIG && ATHLE_CONFIG.CLUB_ID) || ''),
          name: String(clubName || (ATHLE_CONFIG && ATHLE_CONFIG.CLUB_NAME) || ''),
        };
  var queryName = club.name || clubName;

  var fetched = athleFetchLiveTimetableHtml(id, liveDate);
  if (!fetched) {
    Logger.log(
      'Live ajax indisponible pour competition=%s (date=%s) — planning Live reporté',
      id,
      liveDate || '—',
    );
    return {
      fetchedAt: new Date().toISOString(),
      competitionId: id,
      liveId: id,
      liveDate: liveDate || null,
      title: null,
      club: club,
      sourceUrl: ATHLE_SITE + '/direct/' + id,
      source: 'live',
      warning: 'live-ajax-unavailable',
      count: 0,
      participantRows: 0,
      epreuves: [],
    };
  }
  var timetableHtml = fetched.html;
  var events = athleParseLiveTimetableHtml(timetableHtml);
  // Si le filtre date a échoué côté serveur, on a peut‑être toute la compétition :
  // on filtrera plus bas via les en-têtes d’épreuve quand liveDate est demandé.
  if (!events.length) {
    return {
      fetchedAt: new Date().toISOString(),
      competitionId: id,
      liveId: id,
      liveDate: liveDate || null,
      title: null,
      club: club,
      sourceUrl: ATHLE_SITE + '/direct/' + id,
      source: 'live',
      count: 0,
      participantRows: 0,
      epreuves: [],
    };
  }

  var byEpreuve = {};
  var participantCount = 0;
  var officialCount = 0;
  var batchSize = 8;
  for (var offset = 0; offset < events.length; offset += batchSize) {
    var slice = events.slice(offset, offset + batchSize);
    var requests = [];
    for (var i = 0; i < slice.length; i++) {
      requests.push({
        url: athleBuildDirectEpreuveUrl(id, slice[i].epreuveId, slice[i].mode),
        muteHttpExceptions: true,
        headers: {
          'User-Agent': ATHLE_UA,
          Accept: 'text/html,application/xhtml+xml',
          'Accept-Language': 'fr-FR,fr;q=0.9',
        },
      });
    }
    var responses = UrlFetchApp.fetchAll(requests);
    for (var j = 0; j < slice.length; j++) {
      var ev = slice[j];
      var resp = responses[j];
      if (!resp || resp.getResponseCode() >= 400) continue;
      var htmlPage = resp.getContentText('UTF-8');
      // Si l’AJAX n’a pas honoré le filtre date, écarter les épreuves de l’autre journée.
      if (
        liveDate &&
        !fetched.liveDateUsed &&
        !athleDirectEpreuveMatchesLiveDate(htmlPage, liveDate)
      ) {
        continue;
      }
      var athletes =
        Number(ev.mode) === 2
          ? athleParseDirectOfficialResultsClubAthletes(htmlPage, queryName)
          : athleParseDirectStartListClubAthletes(htmlPage, queryName);
      if (!athletes.length) continue;
      if (Number(ev.mode) === 2) officialCount += athletes.length;
      var displayName = ev.epreuveName;
      if (ev.category) displayName = displayName + ' / ' + ev.category;
      var key = athleNormalizeEpreuveName(displayName);
      if (!byEpreuve[key]) {
        byEpreuve[key] = {
          id: ev.epreuveId,
          name: displayName,
          horaire: null,
          seriesSchedule: {},
          participants: [],
        };
      }
      var times = {};
      for (var a = 0; a < athletes.length; a++) {
        var ath = athletes[a];
        if (!athleIsAllowedYouthAthleteCategory(ath.category)) continue;
        participantCount += 1;
        var seriesLabel = ev.series || null;
        if (ath.place && seriesLabel) {
          seriesLabel = seriesLabel + ' · ' + ath.place + 'e';
        } else if (ath.place) {
          seriesLabel = ath.place + 'e';
        }
        byEpreuve[key].participants.push({
          athleteId: ath.athleteId,
          athleteName: ath.athleteName,
          epreuveName: displayName,
          performance: ath.performance,
          series: seriesLabel,
          dossard: null,
          category: ath.category,
          date: null,
          horaire: ev.time || null,
        });
        if (ev.time) times[ev.time] = true;
      }
      var existingTimes = {};
      if (byEpreuve[key].horaire) {
        var prevParts = String(byEpreuve[key].horaire).split(',');
        for (var p = 0; p < prevParts.length; p++) {
          var v = String(prevParts[p] || '').trim();
          if (v) existingTimes[v] = true;
        }
      }
      for (var tk in times) existingTimes[tk] = true;
      var timeKeys = Object.keys(existingTimes).sort();
      byEpreuve[key].horaire =
        timeKeys.length === 1 ? timeKeys[0] : timeKeys.length > 1 ? timeKeys.join(', ') : null;
    }
    if (offset + batchSize < events.length) athleMaybeSleep();
  }

  var epreuves = [];
  for (var nameKey in byEpreuve) {
    if (byEpreuve[nameKey].participants.length) epreuves.push(byEpreuve[nameKey]);
  }
  epreuves.sort(function (a, b) {
    return a.name.localeCompare(b.name, 'fr');
  });

  return {
    fetchedAt: new Date().toISOString(),
    competitionId: id,
    liveId: id,
    liveDate: liveDate || null,
    title: null,
    club: club,
    sourceUrl: ATHLE_SITE + '/direct/' + id,
    source: officialCount ? 'live-results' : 'live-startlists',
    count: epreuves.length,
    participantRows: participantCount,
    officialResults: officialCount,
    epreuves: epreuves,
  };
}

/** Cherche un lien horaires / programme (souvent un PDF externe). */
function athleParseScheduleUrlFromFicheHtml(html) {
  var linkRe = /<a[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
  var m;
  var best = null;
  var bestScore = 0;
  while ((m = linkRe.exec(html)) !== null) {
    var href = String(m[1] || '').trim();
    var label = athleStripHtml(m[2] || '').toLowerCase();
    var hrefLow = href.toLowerCase();
    if (!href || href.indexOf('javascript:') === 0 || href === '#') continue;
    // Liens chrome / Live (le Live a sa propre méta liveUrl).
    if (
      /programme-i-run-clean|trombinoscope|charte-informatique|index-egalite|calendrier_20\d{2}|\/direct\//i.test(
        hrefLow,
      )
    ) {
      continue;
    }
    var absolute = athleAbsoluteUrl(href);
    if (!absolute) continue;
    var isPdf = /\.pdf(\?|#|$)/i.test(hrefLow);
    // « programme » uniquement sur le libellé (sinon /contenu/programme-… matche).
    var labelSchedule = /horaire|start[\s-]?list|timing|programme/i.test(label);
    var hrefSchedule = /horaire|start[\s-]?list|timing/i.test(hrefLow);
    if (!labelSchedule && !hrefSchedule && !isPdf) continue;
    var score = 0;
    if (/horaire/i.test(label) || /horaire/i.test(hrefLow)) score += 40;
    if (labelSchedule || hrefSchedule) score += 20;
    if (isPdf) score += 30;
    if (score > bestScore) {
      bestScore = score;
      best = absolute;
    }
  }
  // Exige un vrai signal « horaires/programme » (évite un PDF de nav au hasard).
  return bestScore >= 40 ? best : null;
}

function athleParseCompetitionFicheNotes(html) {
  // Petite note utile parfois présente sous la fiche (ex. épreuves exclues).
  var m = html.match(
    /Retrouvez les START-LISTS[\s\S]{0,40}?ICI\s*\.\s*([\s\S]{0,280}?)<\//i,
  );
  if (!m) return null;
  var note = athleStripHtml(m[1]);
  return note ? note.replace(/\s+/g, ' ').trim() : null;
}

function athleAbsoluteUrl(href) {
  var value = String(href || '').trim();
  if (!value) return null;
  if (/^https?:\/\//i.test(value)) return value;
  if (value.indexOf('//') === 0) return 'https:' + value;
  if (value.charAt(0) === '/') return ATHLE_SITE + value;
  return ATHLE_SITE + '/' + value;
}

/** Clé stable d’index : résultats si dispo, sinon fiche ; suffixe `:jN` si multi-jours. */
function athleCompetitionKey(comp) {
  var base = '';
  if (comp && comp.resultsId && String(comp.resultsId).indexOf('fiche:') !== 0) {
    base = String(comp.resultsId);
  } else if (comp && comp.ficheId) {
    base = 'fiche:' + String(comp.ficheId);
  } else if (comp && comp.resultsId) {
    base = String(comp.resultsId);
  }
  if (!base) return '';
  if (comp.dayIndex) return base + ':j' + comp.dayIndex;
  return base;
}

/**
 * Compétition « locale » au club (même département),
 * utile pour les compétitions futures sans page résultats.
 */
function athleIsLocalUpcomingCompetition(comp) {
  var dept = String((ATHLE_CONFIG && ATHLE_CONFIG.CLUB_DEPARTEMENT) || '').replace(/^0+/, '');
  var rowDept = String(comp.department || '').replace(/^0+/, '');
  return Boolean(dept && rowDept && dept === rowDept);
}

var ATHLE_MONTHS = {
  janvier: 1,
  fevrier: 2,
  février: 2,
  mars: 3,
  avril: 4,
  mai: 5,
  juin: 6,
  juillet: 7,
  aout: 8,
  août: 8,
  septembre: 9,
  octobre: 10,
  novembre: 11,
  decembre: 12,
  décembre: 12,
};

function athleParseFrenchDateLabel(dateLabel, refYear) {
  var m = String(dateLabel).match(
    /(\d{1,2})(?:\s*-\s*(\d{1,2}))?\s+(janvier|février|fevrier|mars|avril|mai|juin|juillet|août|aout|septembre|octobre|novembre|décembre|decembre)/i,
  );
  if (!m) return null;
  var month = ATHLE_MONTHS[m[3].toLowerCase()];
  return {
    month: month,
    dayStart: Number(m[1]),
    dayEnd: m[2] ? Number(m[2]) : Number(m[1]),
    year: refYear,
  };
}

function athleCompetitionTouchesDate(isoDate, dateLabel, refYear) {
  var parsed = athleParseFrenchDateLabel(dateLabel, refYear);
  if (!parsed) return true;
  var parts = isoDate.split('-');
  var ty = Number(parts[0]);
  var tm = Number(parts[1]) - 1;
  var td = Number(parts[2]);
  for (var d = parsed.dayStart; d <= parsed.dayEnd; d++) {
    if (parsed.year === ty && parsed.month - 1 === tm && d === td) return true;
  }
  return false;
}

function athleCompetitionHaystack(comp) {
  return athleRemoveAccents(
    [comp.label, comp.dateLabel, comp.type, comp.level, comp.resultsTitle]
      .filter(Boolean)
      .join(' '),
  ).toLowerCase();
}

function athleHasU14(text) {
  if (/\bu\s*[-/]?\s*14\b/.test(text)) return true;
  if (/\bu14\b/.test(text)) return true;
  if (/\bbenjamin?s?\b/.test(text)) return true;
  if (/\bbef\b/.test(text)) return true;
  if (/\bequip[\s'-]?athle\b/.test(text) && /\b(u\s*14|14\s*[-/]\s*16|benjamin)/.test(text)) return true;
  return false;
}

function athleHasU16(text) {
  if (/\bu\s*[-/]?\s*16\b/.test(text)) return true;
  if (/\bu16\b/.test(text)) return true;
  if (/\bminimes?\b/.test(text)) return true;
  if (/\bbem\b/.test(text)) return true;
  if (/\bequip[\s'-]?athle\b/.test(text) && /\b(u\s*16|14\s*[-/]\s*16|minime)/.test(text)) return true;
  return false;
}

function athleIsYouthCompetition(comp, categories) {
  categories = categories || ['U14', 'U16'];
  var text = athleCompetitionHaystack(comp);
  for (var i = 0; i < categories.length; i++) {
    if (categories[i] === 'U14' && athleHasU14(text)) return true;
    if (categories[i] === 'U16' && athleHasU16(text)) return true;
  }
  return false;
}

function athleParseCompetitionTitle(html) {
  var m = html.match(/class="mainheaders heading-4">([\s\S]*?)<\/div>/i);
  if (!m) return null;
  return m[1]
    .replace(/<br\s*\/?>/gi, ' — ')
    .replace(/<[^>]+>/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function athleParseClubsFromResultsHtml(html) {
  var clubs = {};
  var re = /<a href="\/bases\/liste\.aspx\?[^"]*frmclub=(\d+)[^"]*">([\s\S]*?)<\/a>/gi;
  var m;
  while ((m = re.exec(html)) !== null) {
    var name = athleStripHtml(m[2]).replace(/\*+$/, '').trim();
    if (name && !clubs[m[1]]) clubs[m[1]] = name;
  }
  return clubs;
}

function athleFindClubInMap(clubs, clubName) {
  for (var id in clubs) {
    if (athleClubNamesMatch(clubs[id], clubName)) {
      return { id: id, name: clubs[id] };
    }
  }
  return null;
}

function athleParseResultsPageUrls(html) {
  var blockMatch = html.match(/id="optionsPagination"[\s\S]*?<\/div>\s*<\/div>/i);
  var block = blockMatch ? blockMatch[0] : '';
  var urls = [];
  var re = /data-url="([^"]+)"/gi;
  var m;
  while ((m = re.exec(block)) !== null) {
    var u = m[1];
    urls.push(u.indexOf('http') === 0 ? u : ATHLE_SITE + u);
  }
  var unique = [];
  for (var i = 0; i < urls.length; i++) {
    if (unique.indexOf(urls[i]) === -1) unique.push(urls[i]);
  }
  return unique;
}

function athleFindClubInCompetition(competitionId, clubName) {
  var entryUrl = athleBuildResultsUrl(competitionId);
  var firstHtml = athleFetchHtml(entryUrl);
  var resultsTitle = athleParseCompetitionTitle(firstHtml);
  var hit = athleFindClubInMap(athleParseClubsFromResultsHtml(firstHtml), clubName);
  if (hit) return { club: hit, resultsTitle: resultsTitle };

  var pageUrls = athleParseResultsPageUrls(firstHtml);
  for (var i = 0; i < pageUrls.length; i++) {
    if (pageUrls[i] === entryUrl) continue;
    athleMaybeSleep();
    var html = athleFetchHtml(pageUrls[i]);
    hit = athleFindClubInMap(athleParseClubsFromResultsHtml(html), clubName);
    if (hit) return { club: hit, resultsTitle: resultsTitle };
  }
  return null;
}

function athleGetCompetitionsForDate(isoDate, clubName, youthCategories) {
  var parts = isoDate.split('-');
  var day = new Date(Number(parts[0]), Number(parts[1]) - 1, Number(parts[2]));
  var url = athleBuildCalendarUrl(day);
  var html = athleFetchHtmlRetry(url, 3);
  if (!html) {
    Logger.log('Calendrier athle.fr indisponible pour %s', isoDate);
    return {
      fetchedAt: new Date().toISOString(),
      date: isoDate,
      clubQuery: clubName,
      youthCategories: youthCategories,
      calendarUnavailable: true,
      calendarCompetitions: 0,
      withResultsBeforeYouthFilter: 0,
      checkedWithResults: 0,
      upcomingWithoutResults: 0,
      count: 0,
      competitions: [],
    };
  }
  var all = athleParseCalendarListHtml(html);
  var refYear = day.getFullYear();
  var onDay = all.filter(function (row) {
    return athleCompetitionTouchesDate(isoDate, row.dateLabel, refYear);
  });

  // Avec résultats OU fiche calendrier (compétitions futures sans résultats encore).
  var candidates = onDay.filter(function (c) {
    return c.resultsId || c.ficheId;
  });
  var beforeYouth = candidates.length;
  if (youthCategories && youthCategories.length) {
    candidates = candidates.filter(function (c) {
      if (athleIsYouthCompetition(c, youthCategories)) return true;
      // À venir locale : le libellé omet souvent U14/U16 (ex. « Épreuves Combinées »).
      // On garde les meetings / championnats salle du département club.
      if (!c.resultsId && athleIsLocalUpcomingCompetition(c)) {
        var typ = athleRemoveAccents(String(c.type || '')).toLowerCase();
        var hay = athleCompetitionHaystack(c);
        if (/\bsalle\b/.test(typ)) return true;
        if (/epreuves?\s+combinees|\btriathlon\b|equip[\s'-]?athle/.test(hay)) return true;
      }
      return false;
    });
  }

  var competitions = [];
  var upcomingWithoutResults = 0;
  for (var i = 0; i < candidates.length; i++) {
    var comp = candidates[i];
    // Multi-jours : le calendrier du 2e jour n’affiche souvent plus la ligne « 28-29 ».
    // Dès qu’on voit la plage, on émet toutes les journées (eventDate distinct).
    var spanDates = athleExpandMultiDayIsoDates(comp.dateLabel, refYear);
    var targetDates = spanDates && spanDates.length ? spanDates : [isoDate];

    if (comp.resultsId) {
      athleMaybeSleep();
      var found = athleFindClubInCompetition(comp.resultsId, clubName);
      if (!found) continue;
      for (var rd = 0; rd < targetDates.length; rd++) {
        var rEventDate = targetDates[rd];
        var rDayInfo = athleMultiDayInfo(rEventDate, comp.dateLabel, refYear);
        var rDayIndex = rDayInfo ? rDayInfo.dayIndex : null;
        var rKeyComp = {
          resultsId: comp.resultsId,
          ficheId: comp.ficheId,
          dayIndex: rDayIndex,
        };
        competitions.push({
          key: athleCompetitionKey(rKeyComp),
          resultsId: comp.resultsId,
          ficheId: comp.ficheId,
          hasResults: true,
          upcoming: false,
          eventDate: rEventDate,
          dayIndex: rDayIndex,
          dayCount: rDayInfo ? rDayInfo.dayCount : null,
          liveDate: rDayInfo ? rDayInfo.liveDate : athleIsoToLiveDate(rEventDate),
          calendarDateLabel: comp.dateLabel,
          calendarLabel: athleLabelWithJournee(comp.label, rDayIndex),
          place: comp.place,
          department: comp.department,
          ligue: comp.ligue,
          type: comp.type,
          level: comp.level,
          resultsTitle: found.resultsTitle,
          club: found.club,
        });
      }
      continue;
    }

    // Pas encore de résultats : on garde les U14/U16 locales (dept / ligue club).
    if (!athleIsLocalUpcomingCompetition(comp)) continue;
    upcomingWithoutResults += 1;
    athleMaybeSleep();
    var ficheMeta = null;
    try {
      ficheMeta = athleFetchCompetitionFicheMeta(comp.fichePath || comp.ficheId);
    } catch (ficheErr) {
      Logger.log(
        '  fiche %s indisponible : %s',
        comp.ficheId || '?',
        ficheErr.message || ficheErr,
      );
    }
    for (var ud = 0; ud < targetDates.length; ud++) {
      var uEventDate = targetDates[ud];
      var uDayInfo = athleMultiDayInfo(uEventDate, comp.dateLabel, refYear);
      var uDayIndex = uDayInfo ? uDayInfo.dayIndex : null;
      var uKeyComp = {
        resultsId: null,
        ficheId: comp.ficheId,
        dayIndex: uDayIndex,
      };
      competitions.push({
        key: athleCompetitionKey(uKeyComp),
        resultsId: null,
        ficheId: comp.ficheId,
        hasResults: false,
        upcoming: true,
        eventDate: uEventDate,
        dayIndex: uDayIndex,
        dayCount: uDayInfo ? uDayInfo.dayCount : null,
        liveDate: uDayInfo ? uDayInfo.liveDate : athleIsoToLiveDate(uEventDate),
        calendarDateLabel: comp.dateLabel,
        calendarLabel: athleLabelWithJournee(comp.label, uDayIndex),
        place: comp.place,
        department: comp.department,
        ligue: comp.ligue,
        type: comp.type,
        level: comp.level,
        resultsTitle: null,
        club: {
          id: String((ATHLE_CONFIG && ATHLE_CONFIG.CLUB_ID) || ''),
          name: String((ATHLE_CONFIG && ATHLE_CONFIG.CLUB_NAME) || clubName || ''),
        },
        ficheUrl:
          (ficheMeta && ficheMeta.ficheUrl) ||
          (comp.fichePath ? ATHLE_SITE + comp.fichePath : null) ||
          (comp.ficheId ? ATHLE_SITE + '/competitions/' + comp.ficheId : null),
        scheduleUrl: (ficheMeta && ficheMeta.scheduleUrl) || null,
        liveUrl: (ficheMeta && ficheMeta.liveUrl) || null,
        liveId: (ficheMeta && ficheMeta.liveId) || null,
        notes: (ficheMeta && ficheMeta.notes) || null,
      });
    }
  }

  return {
    fetchedAt: new Date().toISOString(),
    date: isoDate,
    clubQuery: clubName,
    youthCategories: youthCategories,
    calendarCompetitions: onDay.length,
    withResultsBeforeYouthFilter: beforeYouth,
    checkedWithResults: candidates.length,
    upcomingWithoutResults: upcomingWithoutResults,
    count: competitions.length,
    competitions: competitions,
  };
}

function athleNormalizeSeriesLabel(s) {
  return athleRemoveAccents(String(s)).toLowerCase().replace(/\s+/g, ' ').trim();
}

function athleNormalizeEpreuveName(s) {
  return athleNormalizeSeriesLabel(s).replace(/\s*\/\s*/g, ' / ');
}

function athleParseEpreuveOptions(html) {
  var blockMatch = html.match(/id="optionsEpreuve"[\s\S]*?<\/div>\s*<\/div>/i);
  var block = blockMatch ? blockMatch[0] : '';
  var opts = [];
  var re = /data-url="([^"]+)"[^>]*>([\s\S]*?)<\/div>/gi;
  var m;
  while ((m = re.exec(block)) !== null) {
    var path = m[1];
    var idMatch = path.match(/frmepreuve=([^&]+)/);
    if (!idMatch) continue;
    var name = athleStripHtml(m[2]).replace(/^>\s*|\s*<$/g, '').trim();
    var id = decodeURIComponent(idMatch[1].replace(/\+/g, ' '));
    opts.push({ id: id, name: name });
  }
  return opts;
}

function athleParseClubParticipantRows(html) {
  var rows = [];
  // Lignes club : class="" ou class="bg-background-light-grey" (zébrage).
  // Les résultats récents n’ont parfois plus de lien /athletes/{id}/.
  var trRe =
    /<tr class="(|bg-background-light-grey)">([\s\S]*?)<\/tr>/gi;
  var trMatch;
  while ((trMatch = trRe.exec(html)) !== null) {
    var chunk = trMatch[2];
    var athleteMatch = chunk.match(/\/athletes\/(\d+)/i);
    var tds = [];
    var tdRe = /<td[^>]*>([\s\S]*?)<\/td>/gi;
    var tdMatch;
    while ((tdMatch = tdRe.exec(chunk)) !== null) {
      tds.push(tdMatch[1]);
    }
    if (tds.length < 8) continue;
    var athleteName = athleStripHtml(tds[0]);
    if (!athleteName) continue;
    rows.push({
      athleteId: athleteMatch ? athleteMatch[1] : null,
      athleteName: athleteName,
      epreuveName: athleStripHtml(tds[1]),
      performance: athleStripHtml(tds[2]) || null,
      series: athleStripHtml(tds[3]) || null,
      dossard: athleStripHtml(tds[4]) || null,
      category: athleStripHtml(tds[6]) || null,
      date: athleStripHtml(tds[7]) || null,
    });
  }
  return rows;
}

function athleScheduleAdd(schedule, series, time) {
  if (!series || !time) return;
  schedule[athleNormalizeSeriesLabel(series)] = time;
  var tailMatch = series.match(/finale[\s-]*(.+)/i);
  if (tailMatch) {
    var tail = tailMatch[1].trim();
    schedule[athleNormalizeSeriesLabel(tail)] = time;
    schedule[athleNormalizeSeriesLabel('finale- ' + tail)] = time;
  }
}

function athleParseSeriesSchedule(html) {
  var schedule = {};
  var trRe = /<tr[^>]*>([\s\S]*?)<\/tr>/gi;
  var trMatch;
  while ((trMatch = trRe.exec(html)) !== null) {
    var chunk = trMatch[1];
    var text = athleStripHtml(chunk);
    if (!/\d{1,2}:\d{2}/.test(text)) continue;
    if (chunk.indexOf('Chr :') !== -1) {
      var timeMatch = text.match(/(\d{1,2}:\d{2})\s*$/);
      if (!timeMatch) continue;
      var beforeChr = text.split('Chr :')[0].trim();
      var seriesMatch = beforeChr.match(/(Série \d+|Finale[\w\s\d-]*)/i);
      athleScheduleAdd(schedule, seriesMatch ? seriesMatch[1].trim() : beforeChr, timeMatch[1]);
      continue;
    }
    var pipeMatch = text.match(/(Finale[^|]*|Série \d+)\s*\|\s*(\d{1,2}:\d{2})/i);
    if (pipeMatch) athleScheduleAdd(schedule, pipeMatch[1].trim(), pipeMatch[2]);
  }
  return schedule;
}

function athleLookupSeriesTime(schedule, series) {
  if (!series) return null;
  var key = athleNormalizeSeriesLabel(series);
  if (schedule[key]) return schedule[key];
  var tail = key.replace(/^finale[\s-]*/i, '').trim();
  if (tail && schedule[tail]) return schedule[tail];
  for (var k in schedule) {
    if (k.indexOf(key) !== -1 || key.indexOf(k) !== -1) return schedule[k];
    if (tail && (k.indexOf(tail) !== -1 || tail.indexOf(k) !== -1)) return schedule[k];
  }
  return null;
}

function athleMatchEpreuveId(epreuveName, options) {
  var matched = athleMatchEpreuveOption(epreuveName, options);
  return matched ? matched.id : null;
}

/** Retourne l’option épreuve (id + name complet) ; le tableau club tronque souvent le libellé. */
function athleMatchEpreuveOption(epreuveName, options) {
  var target = athleNormalizeEpreuveName(epreuveName);
  if (!target) return null;
  for (var i = 0; i < options.length; i++) {
    if (athleNormalizeEpreuveName(options[i].name) === target) return options[i];
  }
  for (var j = 0; j < options.length; j++) {
    var n = athleNormalizeEpreuveName(options[j].name);
    if (n.indexOf(target) !== -1 || target.indexOf(n) !== -1) return options[j];
  }
  return null;
}

/** Préfère le libellé complet (option / id) au texte tronqué du tableau club. */
function athlePreferEpreuveDisplayName(candidates) {
  var best = '';
  var bestScore = -1e9;
  for (var i = 0; i < (candidates || []).length; i++) {
    var text = String(candidates[i] || '').replace(/\s+/g, ' ').trim();
    if (!text) continue;
    var score = text.length;
    if (/\([^)]*$/.test(text)) score -= 80;
    if (/\s\/\s*$/.test(text)) score -= 40;
    if (/\s\/\s*[A-Za-z]{2,4}\b/.test(text)) score += 40;
    if (/\)\s*\/\s*[A-Za-z]/.test(text)) score += 20;
    if (score > bestScore) {
      bestScore = score;
      best = text;
    }
  }
  return best.replace(/\s*\/\s*$/, '').trim() || best;
}

/**
 * @param {string} competitionId frmcompetition
 * @param {string} clubNameOrId
 * @param {{id:string,name:string}=} knownClub optionnel (évite une recherche)
 * @param {string=} isoDate si multi-jours, ne garde que les perfs de ce jour
 */
function athleGetClubEpreuvesInCompetition(competitionId, clubNameOrId, knownClub, isoDate) {
  var compId = String(competitionId).trim();
  var club;
  if (knownClub && knownClub.id) {
    club = knownClub;
  } else if (/^\d{5,6}$/.test(String(clubNameOrId).trim())) {
    club = { id: String(clubNameOrId).trim(), name: String(clubNameOrId).trim() };
  } else {
    var found = athleFindClubInCompetition(compId, clubNameOrId);
    if (!found) throw new Error('Club introuvable : ' + clubNameOrId);
    club = found.club;
  }

  var clubUrl = athleBuildResultsUrl(compId, { frmclub: club.id });
  var clubHtml = athleFetchHtml(clubUrl);
  var title = athleParseCompetitionTitle(clubHtml);
  var epreuveOptions = athleParseEpreuveOptions(clubHtml);
  var participantRows = athleParseClubParticipantRows(clubHtml);

  var byEpreuve = {};
  var skippedOtherCategories = 0;
  var skippedOtherDays = 0;
  for (var r = 0; r < participantRows.length; r++) {
    var row = participantRows[r];
    if (isoDate && !athleParticipantMatchesIsoDate(row.date, isoDate)) {
      skippedOtherDays += 1;
      continue;
    }
    // Compétitions multi-niveaux : ne garder que U14/U16 (YOUTH_CATEGORIES).
    if (!athleIsAllowedYouthAthleteCategory(row.category)) {
      skippedOtherCategories += 1;
      continue;
    }
    var matched = athleMatchEpreuveOption(row.epreuveName, epreuveOptions);
    var displayName = athlePreferEpreuveDisplayName([
      matched && matched.name,
      matched && matched.id,
      row.epreuveName,
    ]);
    var key = athleNormalizeEpreuveName(displayName || row.epreuveName);
    if (!byEpreuve[key]) {
      byEpreuve[key] = {
        id: matched ? matched.id : null,
        name: displayName || row.epreuveName,
        horaire: null,
        seriesSchedule: {},
        participants: [],
      };
    } else if (displayName && displayName.length > String(byEpreuve[key].name || '').length) {
      byEpreuve[key].name = displayName;
      if (matched && matched.id) byEpreuve[key].id = matched.id;
    }
    var copy = {};
    for (var pk in row) copy[pk] = row[pk];
    copy.epreuveName = displayName || row.epreuveName;
    copy.horaire = null;
    byEpreuve[key].participants.push(copy);
  }
  if (skippedOtherCategories) {
    Logger.log(
      'Compétition %s — %s participant(s) hors %s ignoré(s)',
      compId,
      skippedOtherCategories,
      (athleAllowedYouthCategories() || []).join('/'),
    );
  }
  if (skippedOtherDays) {
    Logger.log(
      'Compétition %s — %s participant(s) hors journée %s ignoré(s)',
      compId,
      skippedOtherDays,
      isoDate,
    );
  }

  var scheduleCache = {};
  for (var ek in byEpreuve) {
    var entry = byEpreuve[ek];
    if (!entry.id) continue;
    athleMaybeSleep();
    var epreuveUrl = athleBuildResultsUrl(compId, { frmepreuve: entry.id });
    if (!scheduleCache[entry.id]) {
      scheduleCache[entry.id] = athleParseSeriesSchedule(athleFetchHtml(epreuveUrl));
    }
    entry.seriesSchedule = scheduleCache[entry.id];
    var times = {};
    for (var p = 0; p < entry.participants.length; p++) {
      var part = entry.participants[p];
      part.horaire = athleLookupSeriesTime(entry.seriesSchedule, part.series);
      if (part.horaire) times[part.horaire] = true;
    }
    var timeKeys = Object.keys(times).sort();
    entry.horaire = timeKeys.length === 1 ? timeKeys[0] : timeKeys.length > 1 ? timeKeys.join(', ') : null;
  }

  var epreuves = [];
  for (var nameKey in byEpreuve) epreuves.push(byEpreuve[nameKey]);
  epreuves.sort(function (a, b) {
    return a.name.localeCompare(b.name, 'fr');
  });

  return {
    fetchedAt: new Date().toISOString(),
    competitionId: compId,
    title: title,
    club: club,
    sourceUrl: clubUrl,
    count: epreuves.length,
    participantRows: participantRows.length,
    epreuves: epreuves,
  };
}

function athleMaybeSleep() {
  if (typeof ATHLE_CONFIG !== 'undefined' && ATHLE_CONFIG.PAUSE_MS > 0) {
    Utilities.sleep(ATHLE_CONFIG.PAUSE_MS);
  }
}

/**
 * Bilans club (performances) — source pour la liste des athlètes.
 * Ex. frmbase=bilans&frmclub=033011&frmligue=N-A&frmdepartement=033&frmcategorie=BE&frmannee=2026&frmpostback=true
 */
function athleBuildBilansUrl(params) {
  params = params || {};
  var q = [
    'frmbase=bilans',
    'frmmode=1',
    'frmespace=0',
    'frmpostback=true',
    'frmligue=' + encodeURIComponent(String(params.ligue || '')),
    'frmdepartement=' + encodeURIComponent(String(params.department || '')),
    'frmclub=' + encodeURIComponent(String(params.clubId || '')),
    'frmannee=' + encodeURIComponent(String(params.year || '')),
    'frmcategorie=' + encodeURIComponent(String(params.category || '')),
    'frmsexe=' + encodeURIComponent(String(params.sex || '')),
    'frmepreuve=' + encodeURIComponent(String(params.epreuve || '')),
  ];
  if (params.position != null && params.position !== '') {
    q.push('frmposition=' + encodeURIComponent(String(params.position)));
  }
  return ATHLE_SITE + '/bases/liste.aspx?' + q.join('&');
}

function athleBilansYear() {
  if (typeof ATHLE_CONFIG !== 'undefined' && ATHLE_CONFIG.BILANS_YEAR) {
    return Number(ATHLE_CONFIG.BILANS_YEAR);
  }
  var tz =
    typeof ATHLE_CONFIG !== 'undefined' && ATHLE_CONFIG.TIMEZONE
      ? ATHLE_CONFIG.TIMEZONE
      : 'Europe/Paris';
  var now = new Date();
  var year = Number(Utilities.formatDate(now, tz, 'yyyy'));
  var month = Number(Utilities.formatDate(now, tz, 'MM'));
  // La saison FFA N débute en septembre N-1.
  return month >= 9 ? year + 1 : year;
}

/** Année mini des perfs conservées (N - ATHLETE_PERF_MIN_YEAR_OFFSET). */
function athleMinPerformanceYear() {
  var offset = 1;
  if (
    typeof ATHLE_CONFIG !== 'undefined' &&
    ATHLE_CONFIG.ATHLETE_PERF_MIN_YEAR_OFFSET != null
  ) {
    offset = Number(ATHLE_CONFIG.ATHLETE_PERF_MIN_YEAR_OFFSET);
  }
  if (isNaN(offset) || offset < 0) offset = 1;
  return athleBilansYear() - offset;
}

/**
 * Mappe un code bilan FFA (BE/MI/…) vers U14/U16.
 * @return {'U14'|'U16'|null}
 */
function athleYouthCategoryFromBilansCode(code) {
  var c = String(code || '')
    .toUpperCase()
    .replace(/[^A-Z]/g, '');
  if (c.indexOf('BE') === 0) return 'U14';
  if (c.indexOf('MI') === 0) return 'U16';
  return null;
}

/** Catégorie U14/U16 correspondant à l’année de naissance pour une saison donnée. */
function athleYouthCategoryFromBirthYear(birthYear, seasonYear) {
  var birth = Number(birthYear);
  var season = Number(seasonYear);
  if (!birth || !season) return null;
  var age = season - birth;
  if (age === 12 || age === 13) return 'U14';
  if (age === 14 || age === 15) return 'U16';
  return null;
}

/** Code courant BEF/BEM/MIF/MIM à partir de la naissance et du sexe. */
function athleCategoryCodeFromBirthYear(birthYear, sex, seasonYear) {
  var youth = athleYouthCategoryFromBirthYear(birthYear, seasonYear);
  var normalizedSex = String(sex || '').toUpperCase();
  if (!youth || (normalizedSex !== 'F' && normalizedSex !== 'M')) return null;
  return (youth === 'U14' ? 'BE' : 'MI') + normalizedSex;
}

/**
 * Recompose le code complet lorsque la fiche fournit catégorie et sexe séparément
 * (ex. MI + M → MIM). Le code seed sert de secours.
 */
function athleCategoryCodeWithSex(code, sex, seedCode) {
  var normalized = String(code || '')
    .toUpperCase()
    .replace(/[^A-Z]/g, '');
  var normalizedSex = String(sex || '').toUpperCase();
  var seed = String(seedCode || '')
    .toUpperCase()
    .replace(/[^A-Z]/g, '');
  if (/^(BEF|BEM|MIF|MIM)$/.test(normalized)) return normalized;
  if (normalizedSex !== 'F' && normalizedSex !== 'M') {
    var seedSex = seed.match(/[FM]$/);
    normalizedSex = seedSex ? seedSex[0] : '';
  }
  if (/^(BE|MI)$/.test(normalized) && (normalizedSex === 'F' || normalizedSex === 'M')) {
    return normalized + normalizedSex;
  }
  return normalized || seed || null;
}

/**
 * Catégories jeunes autorisées (YOUTH_CATEGORIES).
 * [] / null / undefined → pas de filtre.
 */
function athleAllowedYouthCategories() {
  if (typeof ATHLE_CONFIG === 'undefined' || ATHLE_CONFIG.YOUTH_CATEGORIES == null) {
    return ['U14', 'U16'];
  }
  var cats = ATHLE_CONFIG.YOUTH_CATEGORIES;
  if (!cats.length) return null;
  return cats;
}

/** true si youthCategory ∈ YOUTH_CATEGORIES (ou si aucun filtre). */
function athleIsAllowedYouthCategory(youthCategory) {
  var allowed = athleAllowedYouthCategories();
  if (!allowed) return true;
  var y = String(youthCategory || '');
  for (var i = 0; i < allowed.length; i++) {
    if (String(allowed[i]) === y) return true;
  }
  return false;
}

/** Catégorie participant/bilan (ex. "MIF/12") → U14/U16 autorisé ? */
function athleIsAllowedYouthAthleteCategory(categoryRaw) {
  var parsed = athleParseBilansAthleteCategory(categoryRaw || '');
  return athleIsAllowedYouthCategory(parsed.youthCategory);
}

/**
 * Parse "BEF/ 14" → code, sexe, année de naissance estimée, U14/U16.
 */
function athleParseBilansAthleteCategory(raw) {
  var text = String(raw || '').trim();
  var match = text.match(/^([A-Za-z]{2,4})\s*\/\s*(\d{2})\s*$/);
  var code = match ? match[1].toUpperCase() : text.split('/')[0].trim().toUpperCase();
  var yearSuffix = match ? Number(match[2]) : null;
  var birthYear = yearSuffix == null ? null : yearSuffix >= 30 ? 1900 + yearSuffix : 2000 + yearSuffix;
  var sex = null;
  if (/F$/i.test(code)) sex = 'F';
  else if (/M$/i.test(code)) sex = 'M';
  return {
    raw: text,
    code: code || null,
    sex: sex,
    birthYear: birthYear,
    youthCategory: athleYouthCategoryFromBilansCode(code),
  };
}

function athleParseBilansListHtml(html) {
  var rows = [];
  var trRe = /<tr class="(?!detail-row)[^"]*">([\s\S]*?)<\/tr>/gi;
  var trMatch;
  while ((trMatch = trRe.exec(html)) !== null) {
    var chunk = trMatch[1];
    var athleteMatch = chunk.match(/\/athletes\/(\d+)/i);
    if (!athleteMatch) continue;
    var tds = [];
    var tdRe = /<td[^>]*>([\s\S]*?)<\/td>/gi;
    var tdMatch;
    while ((tdMatch = tdRe.exec(chunk)) !== null) {
      tds.push(athleStripHtml(tdMatch[1]));
    }
    // Place | Performance | Nom | Club | Ligue | Dep. | Infos | Date | Lieu
    if (tds.length < 8) continue;
    rows.push({
      athleteId: athleteMatch[1],
      performance: tds[1] || null,
      name: tds[2] || null,
      clubName: tds[3] || null,
      ligue: tds[4] || null,
      department: tds[5] || null,
      category: tds[6] || null,
      date: tds[7] || null,
      place: tds[8] || null,
    });
  }
  var totalMatch = html.match(/(\d+)\s+r[ée]sultats?/i);
  var positions = [];
  var posRe = /frmposition=(\d+)/gi;
  var posMatch;
  while ((posMatch = posRe.exec(html)) !== null) {
    var n = Number(posMatch[1]);
    if (positions.indexOf(n) === -1) positions.push(n);
  }
  positions.sort(function (a, b) {
    return a - b;
  });
  return {
    rows: rows,
    total: totalMatch ? Number(totalMatch[1]) : rows.length,
    positions: positions,
  };
}

/**
 * Parcourt les pages de bilans pour une catégorie (BE, MI, …).
 */
function athleFetchBilansRowsForCategory(club, year, category) {
  var all = [];
  var position = 0;
  var seen = {};
  var guard = 0;
  while (!seen[position] && guard < 50) {
    seen[position] = true;
    guard += 1;
    var url = athleBuildBilansUrl({
      clubId: club.id,
      ligue: club.ligue,
      department: club.department,
      year: year,
      category: category,
      position: position,
    });
    if (guard > 1) athleMaybeSleep();
    var parsed = athleParseBilansListHtml(athleFetchHtml(url));
    for (var i = 0; i < parsed.rows.length; i++) {
      all.push(parsed.rows[i]);
    }
    var next = null;
    for (var p = 0; p < parsed.positions.length; p++) {
      if (parsed.positions[p] > position) {
        next = parsed.positions[p];
        break;
      }
    }
    if (next == null) break;
    position = next;
  }
  return all;
}

/**
 * Base athlètes U14/U16 du club via les bilans FFA (dédupliqués par athleteId).
 */
function athleGetClubYouthAthletes(options) {
  options = options || {};
  var club = {
    id: String(options.clubId || ATHLE_CONFIG.CLUB_ID || ''),
    name: String(options.clubName || ATHLE_CONFIG.CLUB_NAME || ''),
    ligue: String(options.ligue || ATHLE_CONFIG.CLUB_LIGUE || ''),
    department: String(options.department || ATHLE_CONFIG.CLUB_DEPARTEMENT || ''),
  };
  if (!club.id) throw new Error('CLUB_ID manquant pour les bilans athlètes');

  var year = options.year != null ? Number(options.year) : athleBilansYear();
  var bilansCategories =
    options.bilansCategories || ATHLE_CONFIG.BILANS_YOUTH_CATEGORIES || ['BE', 'MI'];

  var byId = {};
  var performanceRows = 0;

  for (var c = 0; c < bilansCategories.length; c++) {
    var cat = bilansCategories[c];
    Logger.log(
      'Bilans %s — %s',
      cat,
      athleBuildBilansUrl({
        clubId: club.id,
        ligue: club.ligue,
        department: club.department,
        year: year,
        category: cat,
        position: 0,
      }),
    );
    var rows = athleFetchBilansRowsForCategory(club, year, cat);
    performanceRows += rows.length;
    for (var i = 0; i < rows.length; i++) {
      var row = rows[i];
      if (!row.athleteId) continue;
      var parsedCat = athleParseBilansAthleteCategory(row.category);
      if (!athleIsAllowedYouthCategory(parsedCat.youthCategory)) continue;
      var current = byId[row.athleteId];
      if (!current) {
        byId[row.athleteId] = {
          athleteId: row.athleteId,
          name: row.name,
          birthYear: parsedCat.birthYear,
          categoryCode: parsedCat.code,
          youthCategory: parsedCat.youthCategory,
          events: [],
        };
      } else {
        if (!current.name && row.name) current.name = row.name;
        if (!current.birthYear && parsedCat.birthYear) current.birthYear = parsedCat.birthYear;
        if (parsedCat.code) current.categoryCode = parsedCat.code;
        if (parsedCat.youthCategory) current.youthCategory = parsedCat.youthCategory;
      }
    }
  }

  var fromCompetitions = 0;
  if (options.includeCompetitionAthletes !== false) {
    fromCompetitions = athleMergeAthletesFromCompetitionDetails(byId);
    Logger.log('Athlètes ajoutés depuis les compétitions R2 : %s', fromCompetitions);
  }

  var athletes = [];
  for (var id in byId) {
    if (!athleIsAllowedYouthCategory(byId[id].youthCategory)) continue;
    athletes.push(byId[id]);
  }
  athletes.sort(function (a, b) {
    return String(a.name || '').localeCompare(String(b.name || ''), 'fr');
  });

  var enrich =
    options.enrichProfiles != null
      ? !!options.enrichProfiles
      : !!(typeof ATHLE_CONFIG !== 'undefined' && ATHLE_CONFIG.ENRICH_ATHLETE_PROFILES);
  var enriched = 0;
  var enrichErrors = 0;
  var droppedAfterEnrich = 0;
  if (enrich) {
    Logger.log('Enrichissement fiches athlètes (%s) pour PB/SB…', athletes.length);
    for (var a = 0; a < athletes.length; a++) {
      try {
        athleMaybeSleep();
        athleEnrichAthleteFromProfile(athletes[a]);
        enriched += 1;
      } catch (err) {
        enrichErrors += 1;
        Logger.log(
          '  ERREUR fiche %s (%s) : %s',
          athletes[a].athleteId,
          athletes[a].name,
          err.message || err,
        );
      }
    }
    // La fiche profil peut corriger la catégorie (ex. cadet listé par erreur).
    var kept = [];
    for (var k = 0; k < athletes.length; k++) {
      if (athleIsAllowedYouthCategory(athletes[k].youthCategory)) kept.push(athletes[k]);
      else droppedAfterEnrich += 1;
    }
    athletes = kept;
    if (droppedAfterEnrich) {
      Logger.log('Athlètes hors U14/U16 retirés après fiche profil : %s', droppedAfterEnrich);
    }
  }

  return {
    _stats: {
      performanceRows: performanceRows,
      fromCompetitions: fromCompetitions,
      enrichedProfiles: enriched,
      enrichErrors: enrichErrors,
      droppedOtherCategories: droppedAfterEnrich,
      seasonYear: year,
      count: athletes.length,
    },
    athletes: athletes,
  };
}

/**
 * Complète la base avec les athlètes présents dans les JSON compétition R2
 * (ex. U14 absents des bilans mais présents en meeting).
 */
function athleMergeAthletesFromCompetitionDetails(byId) {
  var keys = r2ListObjectKeys();
  var added = 0;
  var skippedNoLongerYouth = 0;
  var currentYear = athleBilansYear();
  for (var i = 0; i < keys.length; i++) {
    var name = athleR2RelativeName(keys[i]);
    if (!/^\d{4}-\d{2}-\d{2}_.+\.json$/i.test(name)) continue;
    if (name.indexOf('_ERROR_') !== -1) continue;
    var detail = null;
    try {
      detail = r2DownloadJsonByObjectKey(keys[i]);
    } catch (err) {
      Logger.log('  skip détail %s : %s', name, err.message || err);
      continue;
    }
    if (!detail || !detail.epreuves) continue;
    for (var e = 0; e < detail.epreuves.length; e++) {
      var parts = detail.epreuves[e].participants || [];
      for (var p = 0; p < parts.length; p++) {
        var part = parts[p];
        var athleteId = part.athleteId ? String(part.athleteId) : '';
        if (!athleteId) continue;
        var parsedCat = athleParseBilansAthleteCategory(part.category || '');
        var currentYouth = athleYouthCategoryFromBirthYear(parsedCat.birthYear, currentYear);
        var currentCode = athleCategoryCodeFromBirthYear(
          parsedCat.birthYear,
          parsedCat.sex,
          currentYear,
        );
        // La catégorie de la compétition peut être historique : on teste la catégorie actuelle.
        if (!athleIsAllowedYouthCategory(currentYouth)) {
          skippedNoLongerYouth += 1;
          continue;
        }
        if (byId[athleteId]) {
          if (!byId[athleteId].name && part.athleteName) byId[athleteId].name = part.athleteName;
          if (!byId[athleteId].birthYear && parsedCat.birthYear) {
            byId[athleteId].birthYear = parsedCat.birthYear;
          }
          if (!byId[athleteId].categoryCode && currentCode) {
            byId[athleteId].categoryCode = currentCode;
            byId[athleteId].youthCategory = currentYouth;
          }
          continue;
        }
        byId[athleteId] = {
          athleteId: athleteId,
          name: part.athleteName || athleteId,
          birthYear: parsedCat.birthYear,
          categoryCode: currentCode,
          youthCategory: currentYouth,
          events: [],
        };
        added += 1;
      }
    }
  }
  if (skippedNoLongerYouth) {
    Logger.log(
      'Participants de compétitions hors U14/U16 en %s ignorés : %s',
      currentYear,
      skippedNoLongerYouth,
    );
  }
  return added;
}

function athleBuildAthleteProfileUrl(athleteId) {
  return ATHLE_SITE + '/athletes/' + encodeURIComponent(String(athleteId));
}

/**
 * Enrichit un athlète avec les PB/SB depuis sa fiche profil (format compact).
 */
function athleEnrichAthleteFromProfile(athlete) {
  var html = athleFetchHtml(athleBuildAthleteProfileUrl(athlete.athleteId));
  var identity = athleParseAthleteProfileIdentity(html);
  if (identity.birthYear) athlete.birthYear = identity.birthYear;
  if (identity.categoryCode) {
    // La fiche profil donne la catégorie actuelle et corrige les données historiques.
    athlete.categoryCode = identity.categoryCode;
    athlete.youthCategory = athleYouthCategoryFromBilansCode(identity.categoryCode);
  }
  athlete.events = athleParseAthleteSeasonBests(html, { detailed: false });
  return athlete;
}

/**
 * Fiche athlète complète (identité + bests détaillés + résultats récents).
 * @param {string} athleteId
 * @param {Object=} seed champs déjà connus (name, categoryCode, …)
 */
function athleFetchAthleteFullDetail(athleteId, seed) {
  seed = seed || {};
  var id = String(athleteId);
  var profileUrl = athleBuildAthleteProfileUrl(id);
  var html = athleFetchHtml(profileUrl);
  var identity = athleParseAthleteProfileIdentity(html);
  var categoryCode = athleCategoryCodeWithSex(
    identity.categoryCode,
    identity.sex,
    seed.categoryCode,
  );
  var youthCategory =
    athleYouthCategoryFromBilansCode(categoryCode) || seed.youthCategory || null;

  return {
    athleteId: id,
    name: identity.displayName || seed.name || id,
    profileUrl: profileUrl,
    fetchedAt: new Date().toISOString(),
    birthYear: identity.birthYear || seed.birthYear || null,
    licence: identity.licence,
    sex: identity.sex || null,
    categoryCode: categoryCode,
    youthCategory: youthCategory,
    club: {
      id: String(seed.clubId || ATHLE_CONFIG.CLUB_ID || ''),
      name: identity.clubName || seed.clubName || ATHLE_CONFIG.CLUB_NAME || '',
    },
    events: athleParseAthleteSeasonBests(html, { detailed: true }),
    recentResults: athleParseAthleteRecentResults(html),
  };
}

/**
 * Index compact dérivé d’une fiche détaillée (pour athletes.json).
 */
function athleCompactAthleteFromDetail(detail) {
  return {
    athleteId: detail.athleteId,
    name: detail.name,
    birthYear: detail.birthYear || null,
    categoryCode: detail.categoryCode,
    youthCategory: detail.youthCategory,
    events: (detail.events || []).map(function (entry) {
      var out = { event: entry.event };
      if (entry.pb) out.pb = entry.pb;
      if (entry.sb) out.sb = entry.sb;
      return out;
    }),
  };
}

function athleParseAthleteProfileIdentity(html) {
  var birth = html.match(/Né\(e\)\s*en\s*:\s*<\/span>\s*(\d{4})/i);
  var club = html.match(/Club\s*:\s*<\/span>\s*([^<]+)/i);
  var licence = html.match(/N°\s*de\s*licence[^:]*:\s*<\/span>\s*([^<]+)/i);
  var cat = html.match(
    /Catégorie\s*\/\s*Nationalité\s*:\s*<\/span>\s*([A-Za-z]{1,4})\s*(?:<span[^>]*>\s*\/\s*<\/span>\s*([A-Za-z]))?/i,
  );
  var sex = cat && cat[2] ? String(cat[2]).toUpperCase() : null;
  var categoryCode = cat
    ? athleCategoryCodeWithSex(String(cat[1]).toUpperCase(), sex, null)
    : null;
  var nameMatch = html.match(/<h2[^>]*>([\s\S]*?)<\/h2>/i);
  return {
    displayName: nameMatch ? athleStripHtml(nameMatch[1]) : null,
    birthYear: birth ? Number(birth[1]) : null,
    clubName: club ? athleStripHtml(club[1]) : null,
    licence: licence ? athleStripHtml(licence[1]) : null,
    categoryCode: categoryCode,
    sex: sex === 'F' || sex === 'M' ? sex : null,
  };
}

/**
 * Tableau « résultats récents » de la fiche (avant les meilleures perfs).
 */
function athleParseAthleteRecentResults(html) {
  var end = html.indexOf('Meilleures performances par saison');
  var chunk = end === -1 ? html : html.substring(0, end);
  var tableMatch = chunk.match(
    /<table[^>]*class="[^"]*base-table[^"]*"[^>]*>([\s\S]*?)<\/table>/i,
  );
  if (!tableMatch) return [];
  var body = tableMatch[1];
  if (!/Epreuve/i.test(body) || !/Performance/i.test(body)) return [];

  var minYear = athleMinPerformanceYear();
  var rows = [];
  var trRe = /<tr(?![^>]*detail-row)[^>]*>([\s\S]*?)<\/tr>/gi;
  var trMatch;
  while ((trMatch = trRe.exec(body)) !== null) {
    var chunkTr = trMatch[1];
    if (/<th\b/i.test(chunkTr)) continue;
    var tds = [];
    var tdRe = /<td[^>]*>([\s\S]*?)<\/td>/gi;
    var tdMatch;
    while ((tdMatch = tdRe.exec(chunkTr)) !== null) {
      tds.push(athleStripHtml(tdMatch[1]));
    }
    // Date | Epreuve | Performance | Vent | Tour | Place | Niveau | Points | Lieu
    if (tds.length < 6) continue;
    if (!tds[0] || !tds[1]) continue;
    var yearInDate = athleYearFromDateLabel(tds[0]);
    // Si l’année est connue et trop ancienne, on ignore ; sinon on garde (table « récente »).
    if (yearInDate != null && yearInDate < minYear) continue;
    rows.push({
      date: tds[0] || null,
      event: tds[1] || null,
      performance: athleCompactMark(tds[2] || ''),
      wind: tds[3] || null,
      round: tds[4] || null,
      place: tds[5] || null,
      level: tds[6] || null,
      points: tds[7] || null,
      venue: tds[8] || null,
    });
  }
  return rows;
}

/** Extrait une année 20xx depuis un libellé de date FFA, sinon null. */
function athleYearFromDateLabel(dateLabel) {
  var match = String(dateLabel || '').match(/\b(20\d{2})\b/);
  return match ? Number(match[1]) : null;
}

/** Nettoie une marque : retire vent / mentions entre parenthèses. */
function athleCompactMark(perf) {
  return String(perf || '')
    .replace(/\([^)]*\)/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Section « Meilleures performances par saison » de la fiche athlète.
 * @param {string} html
 * @param {{detailed?: boolean}=} options detailed=true conserve bySeason[]
 */
function athleParseAthleteSeasonBests(html, options) {
  options = options || {};
  var detailed = !!options.detailed;
  var marker = 'Meilleures performances par saison';
  var start = html.indexOf(marker);
  if (start === -1) return [];
  var rest = html.substring(start);
  var endMatch = rest.substring(marker.length).match(/<h3\b/i);
  var section = endMatch ? rest.substring(0, marker.length + endMatch.index) : rest.substring(0, 40000);

  var parts = section.split(/<div class="headers text-normal mb-10">/i);
  var events = [];
  for (var i = 1; i < parts.length; i++) {
    var part = parts[i];
    var nameMatch = part.match(/^([^<]+)<\/div>/i);
    if (!nameMatch) continue;
    var eventName = athleStripHtml(nameMatch[1]);
    if (!eventName) continue;
    var body = part.substring(nameMatch[0].length);
    var bySeason = [];
    var trRe = /<tr(?![^>]*detail-row)[^>]*>([\s\S]*?)<\/tr>/gi;
    var trMatch;
    while ((trMatch = trRe.exec(body)) !== null) {
      var chunk = trMatch[1];
      if (/<th\b/i.test(chunk)) continue;
      if (/no-border-no-padding/i.test(trMatch[0])) continue;
      var tds = [];
      var tdRe = /<td[^>]*>([\s\S]*?)<\/td>/gi;
      var tdMatch;
      while ((tdMatch = tdRe.exec(chunk)) !== null) {
        tds.push(tdMatch[1]);
      }
      if (tds.length < 3) continue;
      var season = athleStripHtml(tds[0]);
      if (!/^\d{4}$/.test(season)) continue;
      var perfHtml = tds[2];
      bySeason.push({
        season: season,
        date: athleStripHtml(tds[1]),
        performance: athleStripHtml(perfHtml),
        club: tds[3] ? athleStripHtml(tds[3]) : null,
        place: tds[5] ? athleStripHtml(tds[5]) : null,
        highlighted: /<b\b/i.test(perfHtml),
      });
    }
    bySeason = athleFilterSeasonsFromMinYear(bySeason);
    if (!bySeason.length) continue;
    events.push(athleBuildEventBests(eventName, bySeason, detailed));
  }
  return events;
}

/** Garde uniquement les saisons >= N-1 (voir ATHLETE_PERF_MIN_YEAR_OFFSET). */
function athleFilterSeasonsFromMinYear(bySeason) {
  var minYear = athleMinPerformanceYear();
  var kept = [];
  for (var i = 0; i < (bySeason || []).length; i++) {
    var row = bySeason[i];
    if (Number(row.season) >= minYear) kept.push(row);
  }
  return kept;
}

function athleBuildEventBests(eventName, bySeason, detailed) {
  var pb = null;
  var sb = null;
  var latestSeason = null;
  // Après filtre N-1, on recalcule PB/SB sans se fier au gras FFA (souvent all-time).
  for (var i = 0; i < bySeason.length; i++) {
    var row = bySeason[i];
    if (latestSeason == null || Number(row.season) > Number(latestSeason)) {
      latestSeason = row.season;
      sb = row;
    }
    if (!pb || athleIsBetterPerformance(row.performance, pb.performance, eventName)) {
      pb = row;
    }
  }
  var out = { event: eventName };
  if (pb && pb.performance) out.pb = athleCompactMark(pb.performance);
  if (sb && sb.performance) out.sb = athleCompactMark(sb.performance);
  if (detailed) {
    out.bySeason = bySeason.map(function (row) {
      return {
        season: row.season,
        date: row.date,
        performance: athleCompactMark(row.performance),
        place: row.place,
      };
    });
  }
  return out;
}

/**
 * true si perfA est meilleure que perfB pour l’épreuve.
 */
function athleIsBetterPerformance(perfA, perfB, eventName) {
  var a = athlePerformanceMetric(perfA, eventName);
  var b = athlePerformanceMetric(perfB, eventName);
  if (a.value == null || b.value == null) return false;
  return a.lowerIsBetter ? a.value < b.value : a.value > b.value;
}

/**
 * Convertit une perf texte en valeur comparable.
 * @return {{value:number|null, lowerIsBetter:boolean}}
 */
function athlePerformanceMetric(perf, eventName) {
  var raw = String(perf || '');
  var cleaned = raw
    .replace(/\([^)]*\)/g, ' ')
    .replace(/,/g, '.')
    .replace(/\s+/g, ' ')
    .trim();
  var event = String(eventName || '').toLowerCase();

  var pts = cleaned.match(/(\d+(?:\.\d+)?)\s*pts/i);
  if (pts || /triathlon|pentathlon|heptathlon|décathlon|points/i.test(event)) {
    var pv = pts ? Number(pts[1]) : Number((cleaned.match(/(\d+(?:\.\d+)?)/) || [])[1]);
    return { value: isNaN(pv) ? null : pv, lowerIsBetter: false };
  }

  // Distance / hauteur : 3m98, 13m17, 1m02
  var dist = cleaned.match(/(\d+)\s*m\s*(\d+)/i);
  if (dist) {
    var decimals = dist[2].length;
    var meters = Number(dist[1]) + Number(dist[2]) / Math.pow(10, decimals);
    return { value: meters, lowerIsBetter: false };
  }

  // Temps : 3'58''04 | 9''39 | 1°02'' | 58''04
  var time = cleaned.match(/(?:(\d+)['’°])?(\d+)[''″"]{1,2}(\d+)?/);
  if (time) {
    var min = time[1] ? Number(time[1]) : 0;
    var sec = Number(time[2]);
    var hun = time[3] ? Number(time[3]) / Math.pow(10, time[3].length) : 0;
    return { value: min * 60 + sec + hun, lowerIsBetter: true };
  }

  var plain = cleaned.match(/(\d+(?:\.\d+)?)/);
  if (plain) {
    var lower =
      /m\b|haies|steeple|marche|course|relais|\/|sprint/i.test(event) &&
      !/hauteur|longueur|triple|poids|disque|javelot|marteau|perche/i.test(event);
    return { value: Number(plain[1]), lowerIsBetter: lower };
  }
  return { value: null, lowerIsBetter: true };
}
