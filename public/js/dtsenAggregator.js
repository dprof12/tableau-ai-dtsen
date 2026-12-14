/**
 * Client-side Pre-Aggregator & Fingerprint Engine for Tableau AI DTSEN (wb15)
 * Reduces raw 20-worksheet dump (~4,200 tokens) into deterministic precomputed
 * metrics (~450 tokens) before calling the AI backend.
 */
(function (globalScope) {
  'use strict';

  var SKIP_WORKSHEETS = new Set([
    'judul',
    'bar % individu penerima basos',
    'bar % individu penerima bansos',
    'bar % keluarga penerima bansos',
    'kota/kab_distribusi penerima bansos',
    'desil individu',
    'desil individu penerima bansos'
  ]);

  function normName(name) {
    return String(name || '').trim().toLowerCase().replace(/\s+/g, ' ');
  }

  function shouldReadWorksheet(wsName) {
    return !SKIP_WORKSHEETS.has(normName(wsName));
  }

  function parseNumber(val) {
    if (typeof val === 'number') {
      return Number.isFinite(val) ? val : 0;
    }
    if (val === null || val === undefined) return 0;
    var s = String(val).trim();
    if (!s || s === '-' || s.toLowerCase() === 'null') return 0;

    // Strip currency & percent symbols
    s = s.replace(/rp/gi, '').replace(/%/g, '').trim();

    // Handle Indonesian formatting: 10.014.402 or 49,00 or 3.243.905.917.224
    var hasDot = s.indexOf('.') !== -1;
    var hasComma = s.indexOf(',') !== -1;

    if (hasDot && hasComma) {
      // Assume dot = thousand sep, comma = decimal sep
      s = s.replace(/\./g, '').replace(',', '.');
    } else if (hasComma && !hasDot) {
      // e.g. "49,00" -> "49.00"
      s = s.replace(',', '.');
    } else if (hasDot && !hasComma) {
      // Check if dot is thousand separator (e.g. "10.014.402" or "445.705")
      var parts = s.split('.');
      if (parts.length > 2 || (parts.length === 2 && parts[1].length === 3 && parts[0].length <= 3 && parts[0] !== '0')) {
        s = s.replace(/\./g, '');
      }
    }

    var n = parseFloat(s.replace(/[^0-9.-]/g, ''));
    return Number.isFinite(n) ? n : 0;
  }

  function formatIdNum(n) {
    if (!Number.isFinite(n)) return '0';
    return Math.round(n).toLocaleString('id-ID');
  }

  function formatIdPct(n) {
    if (!Number.isFinite(n)) return '0,00%';
    return n.toFixed(2).replace('.', ',') + '%';
  }

  function formatIdRp(n) {
    if (!Number.isFinite(n) || n <= 0) return 'Rp0';
    if (n >= 1e12) return 'Rp' + (n / 1e12).toFixed(2).replace('.', ',') + ' Triliun';
    if (n >= 1e9) return 'Rp' + (n / 1e9).toFixed(2).replace('.', ',') + ' Miliar';
    if (n >= 1e6) return 'Rp' + (n / 1e6).toFixed(2).replace('.', ',') + ' Juta';
    if (n >= 1e3) return 'Rp' + Math.round(n / 1e3).toLocaleString('id-ID') + ' Ribu';
    return 'Rp' + Math.round(n).toLocaleString('id-ID');
  }

  function deduplicateFilters(rawFilters) {
    if (!Array.isArray(rawFilters) || rawFilters.length === 0) return [];
    var map = new Map();
    for (var i = 0; i < rawFilters.length; i++) {
      var f = rawFilters[i];
      if (!f || !f.fieldName) continue;
      var key = String(f.fieldName).trim();
      var vals = Array.isArray(f.appliedValues) ? f.appliedValues : [];
      if (!map.has(key)) map.set(key, new Set());
      var set = map.get(key);
      for (var j = 0; j < vals.length; j++) {
        var v = String(vals[j] || '').trim();
        if (v && v.toLowerCase() !== 'all' && v.toLowerCase() !== '(all)') {
          set.add(v);
        }
      }
    }
    var out = [];
    map.forEach(function (set, fieldName) {
      if (set.size > 0) {
        out.push({ fieldName: fieldName, appliedValues: Array.from(set).sort() });
      }
    });
    out.sort(function (a, b) { return a.fieldName.localeCompare(b.fieldName); });
    return out;
  }

  function findColIdx(columns, candidates) {
    var colsLower = (columns || []).map(function (c) { return normName(c); });
    for (var i = 0; i < candidates.length; i++) {
      var target = normName(candidates[i]);
      for (var j = 0; j < colsLower.length; j++) {
        if (colsLower[j] === target || colsLower[j].indexOf(target) !== -1) {
          return j;
        }
      }
    }
    return -1;
  }

  function extractScalar(sheet) {
    if (!sheet || !Array.isArray(sheet.rows) || sheet.rows.length === 0) return null;
    var row = sheet.rows[0];
    for (var i = 0; i < row.length; i++) {
      var v = parseNumber(row[i]);
      if (v !== 0) return v;
    }
    return parseNumber(row[0]);
  }

  function buildCompactSummary(sheetsData, appliedFilters, dashboardName) {
    var sheets = Array.isArray(sheetsData) ? sheetsData : [];
    var byName = {};
    for (var i = 0; i < sheets.length; i++) {
      byName[normName(sheets[i].worksheetName)] = sheets[i];
    }

    // 1. KPI Cards
    var totalIndividu = extractScalar(byName['jumlah individu']) || 0;
    var penerimaIndividu = extractScalar(byName['jumlah individu penerima bansos']) || 0;
    var pctIndividuRaw = extractScalar(byName['%individu penerima bansos']);
    var totalKeluarga = extractScalar(byName['jumlah keluarga']) || 0;
    var penerimaKeluarga = extractScalar(byName['jumlah keluarga penerima bansos']) || 0;
    var pctKeluargaRaw = extractScalar(byName['%keluarga penerima bansos']);
    var multiIndividu = extractScalar(byName['jumlah individu penerima lebih dari satu bansos']) || 0;
    var multiKeluarga = extractScalar(byName['jumlah keluarga penerima lebih dari satu bansos']) || 0;

    var pctIndividu = pctIndividuRaw !== null ? (pctIndividuRaw <= 1 ? pctIndividuRaw * 100 : pctIndividuRaw)
      : (totalIndividu > 0 ? (penerimaIndividu / totalIndividu) * 100 : 0);
    var pctKeluarga = pctKeluargaRaw !== null ? (pctKeluargaRaw <= 1 ? pctKeluargaRaw * 100 : pctKeluargaRaw)
      : (totalKeluarga > 0 ? (penerimaKeluarga / totalKeluarga) * 100 : 0);

    var kpi = {
      totalIndividu: totalIndividu,
      penerimaIndividu: penerimaIndividu,
      nonPenerimaIndividu: Math.max(0, totalIndividu - penerimaIndividu),
      pctIndividu: formatIdPct(pctIndividu),
      totalKeluarga: totalKeluarga,
      penerimaKeluarga: penerimaKeluarga,
      pctKeluarga: formatIdPct(pctKeluarga),
      multiIndividu: multiIndividu,
      multiKeluarga: multiKeluarga
    };

    // 2. Desil
    var desilSheet = byName['distribusi penerima berdasarkan desil'];
    var desilRows = [];
    var totalDesilPenerima = 0;
    if (desilSheet && Array.isArray(desilSheet.rows)) {
      var dCol = findColIdx(desilSheet.columns, ['kategori desil', 'kelompok desil', 'desil']);
      var dTot = findColIdx(desilSheet.columns, ['nik fixed desil', 'total individu', 'jumlah nik']);
      var dPen = findColIdx(desilSheet.columns, ['jumlah nik penerima', 'penerima program', 'penerima']);
      var dNon = findColIdx(desilSheet.columns, ['bukan penerima', 'non penerima']);
      for (var r = 0; r < desilSheet.rows.length; r++) {
        var row = desilSheet.rows[r];
        var label = String(row[dCol >= 0 ? dCol : 0] || '').trim();
        if (!label) continue;
        var pen = dPen >= 0 ? parseNumber(row[dPen]) : 0;
        var non = dNon >= 0 ? parseNumber(row[dNon]) : 0;
        var tot = dTot >= 0 ? parseNumber(row[dTot]) : (pen + non);
        if (tot === 0 && (pen > 0 || non > 0)) tot = pen + non;
        if (non === 0 && tot > pen) non = tot - pen;
        totalDesilPenerima += pen;
        desilRows.push({
          kelompok: label,
          total: tot,
          penerima: pen,
          nonPenerima: non,
          penetrasiPctNum: tot > 0 ? (pen / tot) * 100 : 0
        });
      }
    }
    var denomPenerima = totalDesilPenerima > 0 ? totalDesilPenerima : penerimaIndividu;
    var desilFormatted = desilRows.map(function (d) {
      return {
        kelompok: d.kelompok,
        total: formatIdNum(d.total),
        penerima: formatIdNum(d.penerima),
        nonPenerima: formatIdNum(d.nonPenerima),
        penetrasiPct: formatIdPct(d.penetrasiPctNum),
        belumTerimaPct: formatIdPct(d.total > 0 ? (d.nonPenerima / d.total) * 100 : 0),
        kontribusiPenerimaPct: formatIdPct(denomPenerima > 0 ? (d.penerima / denomPenerima) * 100 : 0)
      };
    });

    // 3. Wilayah
    var wilSheet = byName['distribusi penerima berdasarkan wilayah'];
    var wilRows = [];
    var totalWilPop = 0;
    if (wilSheet && Array.isArray(wilSheet.rows)) {
      var wCol = findColIdx(wilSheet.columns, ['kabupaten', 'wilayah', 'kota']);
      var wTot = findColIdx(wilSheet.columns, ['jumlah nik', 'total penduduk']);
      var wPen = findColIdx(wilSheet.columns, ['jumlah nik penerima', 'penerima']);
      var wPct = findColIdx(wilSheet.columns, ['% individu', 'penetrasi']);
      for (var wr = 0; wr < wilSheet.rows.length; wr++) {
        var wrow = wilSheet.rows[wr];
        var wname = String(wrow[wCol >= 0 ? wCol : 0] || '').trim();
        if (!wname) continue;
        var wtot = wTot >= 0 ? parseNumber(wrow[wTot]) : 0;
        var wpen = wPen >= 0 ? parseNumber(wrow[wPen]) : 0;
        var wpctRaw = wPct >= 0 ? parseNumber(wrow[wPct]) : null;
        var wpct = wtot > 0 ? (wpen / wtot) * 100 : (wpctRaw !== null ? (wpctRaw <= 1 ? wpctRaw * 100 : wpctRaw) : 0);
        totalWilPop += wtot;
        wilRows.push({ nama: wname, total: wtot, penerima: wpen, penetrasiNum: wpct });
      }
    }
    wilRows.sort(function (a, b) { return b.total - a.total; });
    var wilDenom = totalWilPop > 0 ? totalWilPop : totalIndividu;
    var wilFormatted = wilRows.map(function (w) {
      return {
        nama: w.nama,
        total: formatIdNum(w.total),
        penerima: formatIdNum(w.penerima),
        penetrasiPct: formatIdPct(w.penetrasiNum),
        sharePopulasiPct: formatIdPct(wilDenom > 0 ? (w.total / wilDenom) * 100 : 0)
      };
    });

    var wilMeta = null;
    if (wilRows.length > 0) {
      var sortedByPct = wilRows.slice().sort(function (a, b) { return b.penetrasiNum - a.penetrasiNum; });
      var top3Share = wilRows.slice(0, 3).reduce(function (acc, w) {
        return acc + (wilDenom > 0 ? (w.total / wilDenom) * 100 : 0);
      }, 0);
      var hi = sortedByPct[0];
      var lo = sortedByPct[sortedByPct.length - 1];
      wilMeta = {
        top3Nama: wilRows.slice(0, 3).map(function (w) { return w.nama; }),
        top3SharePct: formatIdPct(top3Share),
        tertinggi: { nama: hi.nama, penetrasiPct: formatIdPct(hi.penetrasiNum), penerima: formatIdNum(hi.penerima) },
        terendah: { nama: lo.nama, penetrasiPct: formatIdPct(lo.penetrasiNum), penerima: formatIdNum(lo.penerima) },
        disparitasPoinPct: (hi.penetrasiNum - lo.penetrasiNum).toFixed(2).replace('.', ',') + ' poin persentase'
      };
    }

    // 4. Multi-Program
    var mpSheet = byName['distribusi penerima berdasarkan jumlah program yang diterima'];
    var mpRows = [];
    var mpTotal = 0;
    if (mpSheet && Array.isArray(mpSheet.rows)) {
      var mpCol = findColIdx(mpSheet.columns, ['jumlah program', 'kategori']);
      var mpVal = findColIdx(mpSheet.columns, ['jumlah nik penerima', 'penerima']);
      var mpAgg = new Map();
      for (var mr = 0; mr < mpSheet.rows.length; mr++) {
        var mrow = mpSheet.rows[mr];
        var mlabel = String(mrow[mpCol >= 0 ? mpCol : 0] || '').trim();
        if (!mlabel) continue;
        var mval = mpVal >= 0 ? parseNumber(mrow[mpVal]) : 0;
        mpAgg.set(mlabel, (mpAgg.get(mlabel) || 0) + mval);
        mpTotal += mval;
      }
      mpAgg.forEach(function (val, label) {
        mpRows.push({ label: label, jiwa: val });
      });
      mpRows.sort(function (a, b) { return b.jiwa - a.jiwa; });
    }
    var mpDenom = mpTotal > 0 ? mpTotal : penerimaIndividu;
    var multiProgram = {
      totalPenerima: formatIdNum(mpDenom),
      rincian: mpRows.map(function (m) {
        return {
          label: m.label,
          jiwa: formatIdNum(m.jiwa),
          pct: formatIdPct(mpDenom > 0 ? (m.jiwa / mpDenom) * 100 : 0)
        };
      })
    };

    // 5. Pola Usia (collapse Sankey rows into age-range & program summary)
    var sankeySheet = byName['sankey program lebih dari 1'];
    var polaUsia = [];
    if (sankeySheet && Array.isArray(sankeySheet.rows)) {
      var uCol = findColIdx(sankeySheet.columns, ['rentang usia', 'usia']);
      var pCol = findColIdx(sankeySheet.columns, ['nama program', 'klasifikasi program']);
      var vCol = findColIdx(sankeySheet.columns, ['jumlah nik penerima', 'penerima']);
      var ageMap = new Map();
      for (var sr = 0; sr < sankeySheet.rows.length; sr++) {
        var srow = sankeySheet.rows[sr];
        var age = uCol >= 0 ? String(srow[uCol] || '').trim() : '';
        var prog = pCol >= 0 ? String(srow[pCol] || '').trim() : '';
        var cnt = vCol >= 0 ? parseNumber(srow[vCol]) : 0;
        if (!age) continue;
        if (!ageMap.has(age)) ageMap.set(age, { total: 0, progs: new Map() });
        var entry = ageMap.get(age);
        entry.total += cnt;
        if (prog) entry.progs.set(prog, (entry.progs.get(prog) || 0) + cnt);
      }
      var ageList = [];
      ageMap.forEach(function (val, age) {
        var topProgs = Array.from(val.progs.entries())
          .sort(function (a, b) { return b[1] - a[1]; })
          .slice(0, 3)
          .map(function (x) { return x[0]; });
        ageList.push({ rentangUsia: age, total: val.total, programDominan: topProgs });
      });
      ageList.sort(function (a, b) { return b.total - a.total; });
      polaUsia = ageList.slice(0, 6).map(function (a) {
        return {
          rentangUsia: a.rentangUsia,
          jiwa: formatIdNum(a.total),
          programDominan: a.programDominan
        };
      });
    }

    // 6. Anggaran (merge Treemap + Bar Anggaran)
    var treeSheet = byName['treemap jumlah penerima menurut program'];
    var angSheet = byName['distribusi alokasi anggaran menurut program'];
    var progMap = new Map();

    if (treeSheet && Array.isArray(treeSheet.rows)) {
      var tpCol = findColIdx(treeSheet.columns, ['nama program', 'jenis_bansos']);
      var tvCol = findColIdx(treeSheet.columns, ['jumlah nik', 'penerima']);
      var taCol = findColIdx(treeSheet.columns, ['nominal', 'anggaran']);
      for (var tr = 0; tr < treeSheet.rows.length; tr++) {
        var trow = treeSheet.rows[tr];
        var pname = String(trow[tpCol >= 0 ? tpCol : 0] || '').trim();
        if (!pname) continue;
        if (!progMap.has(pname)) progMap.set(pname, { penerima: 0, anggaran: 0 });
        var pe = progMap.get(pname);
        if (tvCol >= 0) pe.penerima += parseNumber(trow[tvCol]);
        if (taCol >= 0) pe.anggaran += parseNumber(trow[taCol]);
      }
    }
    if (angSheet && Array.isArray(angSheet.rows)) {
      var apCol = findColIdx(angSheet.columns, ['nama program']);
      var aaCol = findColIdx(angSheet.columns, ['nominal', 'anggaran']);
      var angAgg = new Map();
      for (var ar = 0; ar < angSheet.rows.length; ar++) {
        var arow = angSheet.rows[ar];
        var apname = String(arow[apCol >= 0 ? apCol : 0] || '').trim();
        if (!apname) continue;
        var aval = aaCol >= 0 ? parseNumber(arow[aaCol]) : 0;
        angAgg.set(apname, (angAgg.get(apname) || 0) + aval);
      }
      angAgg.forEach(function (val, pname) {
        if (!progMap.has(pname)) progMap.set(pname, { penerima: 0, anggaran: val });
        else if (val > 0) progMap.get(pname).anggaran = val;
      });
    }

    var totalAnggaran = 0;
    var progList = [];
    progMap.forEach(function (val, pname) {
      totalAnggaran += val.anggaran;
      progList.push({ nama: pname, penerima: val.penerima, anggaran: val.anggaran });
    });
    progList.sort(function (a, b) { return b.anggaran - a.anggaran || b.penerima - a.penerima; });

    var anggaran = {
      totalAnggaran: formatIdRp(totalAnggaran),
      program: progList.map(function (p) {
        var unitCost = p.penerima > 0 && p.anggaran > 0 ? p.anggaran / p.penerima : 0;
        return {
          nama: p.nama,
          penerima: formatIdNum(p.penerima),
          anggaran: formatIdRp(p.anggaran),
          porsiPct: formatIdPct(totalAnggaran > 0 ? (p.anggaran / totalAnggaran) * 100 : 0),
          unitCost: unitCost > 0 ? formatIdRp(unitCost) : 'Rp0'
        };
      })
    };

    var summary = {
      dashboardName: dashboardName || 'Executive Dashboard DTSEN',
      kpi: {
        totalIndividu: formatIdNum(kpi.totalIndividu),
        penerimaIndividu: formatIdNum(kpi.penerimaIndividu),
        nonPenerimaIndividu: formatIdNum(kpi.nonPenerimaIndividu),
        pctIndividu: kpi.pctIndividu,
        totalKeluarga: formatIdNum(kpi.totalKeluarga),
        penerimaKeluarga: formatIdNum(kpi.penerimaKeluarga),
        pctKeluarga: kpi.pctKeluarga,
        multiIndividu: formatIdNum(kpi.multiIndividu),
        multiKeluarga: formatIdNum(kpi.multiKeluarga)
      },
      desil: desilFormatted,
      wilayah: wilFormatted,
      wilayahMeta: wilMeta,
      multiProgram: multiProgram,
      polaUsia: polaUsia,
      anggaran: anggaran
    };

    // Safe fallback if worksheet names changed completely
    var hasStructuredData = kpi.totalIndividu > 0 || desilFormatted.length > 0 || wilFormatted.length > 0;
    if (!hasStructuredData && sheets.length > 0) {
      summary.fallbackSheets = sheets.slice(0, 8).map(function (s) {
        return {
          worksheetName: s.worksheetName,
          columns: s.columns,
          rows: (s.rows || []).slice(0, 15)
        };
      });
    }

    return summary;
  }

  function computeFingerprint(summary, filters, language) {
    var str = JSON.stringify({ s: summary, f: filters || [], l: language || 'id' });
    // FNV-1a 32-bit hash
    var h = 0x811c9dc5;
    for (var i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = (h + ((h << 1) + (h << 4) + (h << 7) + (h << 8) + (h << 24))) >>> 0;
    }
    return 'fp_' + h.toString(16);
  }

  var api = {
    SKIP_WORKSHEETS: SKIP_WORKSHEETS,
    shouldReadWorksheet: shouldReadWorksheet,
    parseNumber: parseNumber,
    formatIdNum: formatIdNum,
    formatIdPct: formatIdPct,
    formatIdRp: formatIdRp,
    deduplicateFilters: deduplicateFilters,
    buildCompactSummary: buildCompactSummary,
    computeFingerprint: computeFingerprint
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
  if (globalScope) {
    globalScope.DtsenAggregator = api;
  }
})(typeof window !== 'undefined' ? window : globalThis);
