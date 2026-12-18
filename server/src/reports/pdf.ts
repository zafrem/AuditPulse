import fs from 'node:fs';
import PDFDocument from 'pdfkit';
import type { EvaluationRun, LawBaseline, RuleEvaluationItem } from '../types.js';
import type { Provenance } from '../engine/provenance.js';
import type { WeeklyDeltaSummary } from '../db.js';
import type { ReportAnalysisCommentary } from '../engine/reportAnalysis.js';

export interface PdfFrameworkRow {
  id: string;
  shortName: string;
  name: string;
  jurisdiction: string;
  complianceRate: number;
  passCount: number;
  warnCount: number;
  failCount: number;
  unknownCount: number;
  delta?: number | null;
}

export interface PdfReportOptions {
  analysis?: ReportAnalysisCommentary | null;
  weeklyDelta?: WeeklyDeltaSummary | null;
  frameworks?: PdfFrameworkRow[];
  reportTitle?: string;
  domainHeading?: string;
  hideFrameworkTable?: boolean;
}

interface FontPair {
  regular: { path: string; family?: string };
  bold: { path: string; family?: string };
}

function resolveKoreanFonts(): FontPair | null {
  const envPath = process.env.PDF_FONT_PATH?.trim();
  if (envPath && fs.existsSync(envPath)) {
    return { regular: { path: envPath }, bold: { path: envPath } };
  }
  const sdNeo = '/System/Library/Fonts/AppleSDGothicNeo.ttc';
  if (fs.existsSync(sdNeo)) {
    return {
      regular: { path: sdNeo, family: 'AppleSDGothicNeo-Regular' },
      bold: { path: sdNeo, family: 'AppleSDGothicNeo-Bold' },
    };
  }
  const fallbacks = [
    '/Library/Fonts/NanumGothic.ttf',
    '/usr/share/fonts/truetype/nanum/NanumGothic.ttf',
    '/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc',
    '/System/Library/Fonts/Supplemental/AppleGothic.ttf',
  ];
  for (const p of fallbacks) {
    if (fs.existsSync(p)) {
      return { regular: { path: p }, bold: { path: p } };
    }
  }
  return null;
}

const STATUS_LABEL: Record<RuleEvaluationItem['status'], string> = {
  PASS: '충족',
  WARN: '임박',
  PARTIAL: '부분충족',
  FAIL: '미충족',
  'N/A': '해당없음',
  UNKNOWN: '판정불가',
};

const STATUS_STYLE: Record<RuleEvaluationItem['status'], { text: string; bg: string; border: string }> = {
  PASS: { text: '#047857', bg: '#ecfdf5', border: '#a7f3d0' },
  WARN: { text: '#b45309', bg: '#fffbeb', border: '#fde68a' },
  PARTIAL: { text: '#c2410c', bg: '#fff7ed', border: '#fed7aa' },
  FAIL: { text: '#b91c1c', bg: '#fef2f2', border: '#fecaca' },
  'N/A': { text: '#525252', bg: '#f4f4f5', border: '#e5e5e5' },
  UNKNOWN: { text: '#6d28d9', bg: '#f5f3ff', border: '#ddd6fe' },
};

const SEV_STYLE: Record<string, { text: string; bg: string }> = {
  CRITICAL: { text: '#991b1b', bg: '#fee2e2' },
  HIGH: { text: '#9a3412', bg: '#ffedd5' },
  MEDIUM: { text: '#92400e', bg: '#fef3c7' },
  LOW: { text: '#525252', bg: '#f4f4f5' },
};

function rateColor(rate: number): string {
  if (rate >= 85) return '#059669';
  if (rate >= 65) return '#d97706';
  return '#dc2626';
}

function formatDeltaText(val: number | null | undefined, unit: string, invertGood = false): { text: string; color: string } | null {
  if (val === null || val === undefined) return null;
  if (val === 0) return { text: '변동 없음', color: '#737373' };
  const isGood = invertGood ? val < 0 : val > 0;
  const sign = val > 0 ? `+${val}` : `${val}`;
  const arrow = val > 0 ? '▲' : '▼';
  return { text: `${arrow} ${sign}${unit}`, color: isGood ? '#059669' : '#dc2626' };
}

export async function generatePdfReport(
  evaluation: EvaluationRun,
  lawBaselines: LawBaseline[],
  provenance?: Provenance,
  options: PdfReportOptions = {},
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({
      size: 'A4',
      margin: 0,
      bufferPages: true,
      info: {
        Title: `AuditPulse 진단 리포트 - ${evaluation.companyName}`,
        Author: 'AuditPulse',
      },
    });

    const chunks: Buffer[] = [];
    doc.on('data', (chunk: Buffer) => chunks.push(chunk));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    const fonts = resolveKoreanFonts();
    let hasCustomFont = false;
    if (fonts) {
      try {
        if (fonts.regular.family) {
          doc.registerFont('Body', fonts.regular.path, fonts.regular.family);
        } else {
          doc.registerFont('Body', fonts.regular.path);
        }
        if (fonts.bold.family) {
          doc.registerFont('BodyBold', fonts.bold.path, fonts.bold.family);
        } else {
          doc.registerFont('BodyBold', fonts.bold.path);
        }
        hasCustomFont = true;
      } catch {
        hasCustomFont = false;
      }
    }

    const useRegular = () => doc.font(hasCustomFont ? 'Body' : 'Helvetica');
    const useBold = () => doc.font(hasCustomFont ? 'BodyBold' : 'Helvetica-Bold');

    const PAGE_W = doc.page.width; // 595.28
    const PAGE_H = doc.page.height; // 841.89
    const MX = 40;
    const CONTENT_W = PAGE_W - MX * 2;
    const FOOTER_Y = PAGE_H - 36;
    const MAX_Y = PAGE_H - 54;
    const TOP_CONT_Y = 52;

    let y = 0;

    const addPageWithHeader = (onNewPage?: () => void) => {
      doc.addPage();
      y = TOP_CONT_Y;
      if (onNewPage) onNewPage();
    };

    const ensureSpace = (needed: number, onNewPage?: () => void) => {
      if (y + needed > MAX_Y) {
        addPageWithHeader(onNewPage);
      }
    };

    const drawSectionHeading = (num: string, title: string, rightNote?: string, minFollowing = 40) => {
      ensureSpace(34 + minFollowing);
      y += 6;
      useBold().fontSize(11.5).fillColor('#111111').text(`${num}. ${title}`, MX, y, { width: CONTENT_W - 140 });
      if (rightNote) {
        useRegular().fontSize(8).fillColor('#737373').text(rightNote, MX, y + 3, { width: CONTENT_W, align: 'right' });
      }
      y += 18;
      doc.moveTo(MX, y).lineTo(PAGE_W - MX, y).lineWidth(1).strokeColor('#111111').stroke();
      y += 10;
    };

    const drawPill = (x: number, py: number, text: string, bg: string, color: string, border?: string, fontSize = 7.5): number => {
      useBold().fontSize(fontSize);
      const tw = doc.widthOfString(text);
      const pw = tw + 12;
      const ph = fontSize + 7;
      if (border) {
        doc.roundedRect(x, py, pw, ph, 4).lineWidth(0.7).fillAndStroke(bg, border);
      } else {
        doc.roundedRect(x, py, pw, ph, 4).fill(bg);
      }
      doc.fillColor(color).text(text, x + 6, py + 3, { lineBreak: false });
      return pw;
    };

    const { summary } = evaluation;
    const weekly = options.weeklyDelta ?? null;
    const periodLabel = weekly?.hasBaseline ? (weekly.isFullWindow ? '7일 전 대비' : `${weekly.actualDaysDiff}일 전 대비`) : '';

    // =========================================================================
    // 0. COVER HEADER BANNER (Black & White)
    // =========================================================================
    doc.rect(0, 0, PAGE_W, 92).fill('#0a0a0a');
    doc.roundedRect(MX, 22, 26, 26, 6).fill('#ffffff');
    useBold().fontSize(11).fillColor('#0a0a0a').text('AP', MX, 29, { width: 26, align: 'center', lineBreak: false });

    const headerTitle = options.reportTitle ?? 'AuditPulse 컴플라이언스 진단 리포트';
    useBold().fontSize(16.5).fillColor('#ffffff').text(headerTitle, MX + 36, 22, { lineBreak: false });
    useRegular()
      .fontSize(8.5)
      .fillColor('#a3a3a3')
      .text(
        `대상: ${evaluation.companyName}   |   평가 ID: ${evaluation.id}   |   실행: ${evaluation.executedAt.slice(0, 19).replace('T', ' ')} UTC`,
        MX + 36,
        44,
        { width: CONTENT_W - 36, ellipsis: true, lineBreak: false },
      );

    const metaLine = [
      `규칙셋 ${evaluation.rulesetVersion}`,
      `법령 기준 ${evaluation.lawBaselineVersion}`,
      `트리거 ${evaluation.trigger}`,
      provenance?.evaluation?.resultHash ? `결과 해시 ${provenance.evaluation.resultHash.slice(0, 14)}` : '',
    ]
      .filter(Boolean)
      .join('   ·   ');
    useRegular().fontSize(7.5).fillColor('#737373').text(metaLine, MX, 70, { width: CONTENT_W, ellipsis: true, lineBreak: false });

    y = 108;

    // =========================================================================
    // 1. 종합 분석 코멘트 (최상단)
    // =========================================================================
    const analysis = options.analysis ?? null;
    const hasAnalysis = Boolean(analysis && (analysis.summary || analysis.keyRisks.length > 0 || analysis.recommendations.length > 0));
    const sourceBadgeText = !hasAnalysis ? '미작성' : analysis!.source === 'CLAUDE' ? 'Claude AI 분석' : '담당자 작성';

    drawSectionHeading(
      '1',
      '종합 분석 코멘트 (Executive Analysis)',
      analysis?.updatedAt ? `작성: ${analysis.updatedAt.slice(0, 10)} (${analysis.updatedBy || '관리자'})` : undefined,
    );

    if (!hasAnalysis) {
      const boxH = 54;
      ensureSpace(boxH + 8);
      doc.roundedRect(MX, y, CONTENT_W, boxH, 6).lineWidth(0.8).fillAndStroke('#fafafa', '#d4d4d4');
      doc.rect(MX, y, 4, boxH).fill('#111111');
      useBold().fontSize(9).fillColor('#111111').text('분석 코멘트 영역', MX + 16, y + 12);
      useRegular()
        .fontSize(8.3)
        .fillColor('#525252')
        .text(
          '작성된 분석 코멘트가 없습니다. 대시보드 → [PDF 분석 코멘트]에서 직접 입력하거나 Claude AI로 자동 생성한 뒤 PDF를 다시 다운로드하세요.',
          MX + 16,
          y + 28,
          { width: CONTENT_W - 28 },
        );
      y += boxH + 12;
    } else {
      const padX = 16;
      const innerW = CONTENT_W - padX * 2;
      useRegular().fontSize(9);
      const summaryH = analysis!.summary ? doc.heightOfString(analysis!.summary, { width: innerW, lineGap: 2.5 }) : 0;

      const hasCols = analysis!.keyRisks.length > 0 || analysis!.recommendations.length > 0;
      const colW = (innerW - 18) / 2;
      let leftH = 0;
      let rightH = 0;
      if (hasCols) {
        useRegular().fontSize(8.2);
        leftH = 16;
        for (const r of analysis!.keyRisks) leftH += doc.heightOfString(`- ${r}`, { width: colW, lineGap: 1.5 }) + 3;
        rightH = 16;
        for (const r of analysis!.recommendations) rightH += doc.heightOfString(`- ${r}`, { width: colW, lineGap: 1.5 }) + 3;
      }
      const colsH = hasCols ? Math.max(leftH, rightH) : 0;
      const boxH = 30 + (summaryH > 0 ? summaryH + 10 : 0) + (colsH > 0 ? colsH + 8 : 0) + 10;

      ensureSpace(boxH + 8);
      doc.roundedRect(MX, y, CONTENT_W, boxH, 6).lineWidth(0.9).fillAndStroke('#fafafa', '#d4d4d4');
      doc.rect(MX, y, 4, boxH).fill('#111111');

      drawPill(MX + padX, y + 10, sourceBadgeText, '#111111', '#ffffff', undefined, 7.2);
      if (analysis!.source === 'CLAUDE' && analysis!.model) {
        useRegular().fontSize(7.2).fillColor('#737373').text(`모델: ${analysis!.model} (익명화 요약 기반)`, MX + padX + 86, y + 13, { lineBreak: false });
      }

      let cy = y + 32;
      if (analysis!.summary) {
        useRegular().fontSize(9).fillColor('#171717').text(analysis!.summary, MX + padX, cy, { width: innerW, lineGap: 2.5 });
        cy += summaryH + 10;
      }

      if (hasCols) {
        doc.moveTo(MX + padX, cy - 3).lineTo(PAGE_W - MX - padX, cy - 3).lineWidth(0.5).strokeColor('#e5e5e5').stroke();
        cy += 4;
        const leftX = MX + padX;
        const rightX = leftX + colW + 18;

        useBold().fontSize(8.5).fillColor('#b91c1c').text('주요 리스크', leftX, cy);
        let ly = cy + 14;
        useRegular().fontSize(8.2).fillColor('#262626');
        for (const r of analysis!.keyRisks) {
          const h = doc.heightOfString(`- ${r}`, { width: colW, lineGap: 1.5 });
          doc.text(`- ${r}`, leftX, ly, { width: colW, lineGap: 1.5 });
          ly += h + 3;
        }

        useBold().fontSize(8.5).fillColor('#047857').text('우선 권고 사항', rightX, cy);
        let ry = cy + 14;
        useRegular().fontSize(8.2).fillColor('#262626');
        for (const r of analysis!.recommendations) {
          const h = doc.heightOfString(`- ${r}`, { width: colW, lineGap: 1.5 });
          doc.text(`- ${r}`, rightX, ry, { width: colW, lineGap: 1.5 });
          ry += h + 3;
        }
      }

      y += boxH + 12;
    }

    // =========================================================================
    // 2. 핵심 지표 요약 (4 KPI 카드 + 멀티 프레임워크)
    // =========================================================================
    drawSectionHeading('2', '핵심 지표 요약', weekly?.hasBaseline ? `${periodLabel} (${weekly.baselineDate} -> ${weekly.currentDate})` : '7일 이력 누적 중');

    const gap = 10;
    const cardW = (CONTENT_W - gap * 3) / 4;
    const cardH = 68;
    ensureSpace(cardH + 14);

    const kpiCards = [
      {
        label: '종합 준수율',
        value: `${summary.complianceRate}%`,
        color: rateColor(summary.complianceRate),
        sub: `적용 ${summary.applicableRules} / 전체 ${summary.totalRules}`,
        delta: formatDeltaText(weekly?.hasBaseline ? weekly.complianceRateDelta : null, '%p', false),
      },
      {
        label: '충족 (PASS)',
        value: `${summary.passCount}건`,
        color: '#059669',
        sub: '기준 충족 및 증적 유효',
        delta: formatDeltaText(weekly?.hasBaseline ? weekly.passDelta : null, '건', false),
      },
      {
        label: '미충족 (FAIL / PARTIAL)',
        value: `${summary.failCount + summary.partialCount}건`,
        color: '#dc2626',
        sub: `Critical ${summary.criticalFailCount} · High ${summary.highFailCount}`,
        delta: formatDeltaText(weekly?.hasBaseline ? weekly.failDelta : null, '건', true),
      },
      {
        label: '임박 / 판정불가',
        value: `${summary.warnCount} / ${summary.unknownCount ?? 0}`,
        color: '#d97706',
        sub: `WARN ${summary.warnCount} · UNKNOWN ${summary.unknownCount ?? 0}`,
        delta: formatDeltaText(weekly?.hasBaseline ? weekly.warnDelta : null, '건', true),
      },
    ];

    kpiCards.forEach((c, i) => {
      const cx = MX + i * (cardW + gap);
      doc.roundedRect(cx, y, cardW, cardH, 6).lineWidth(0.8).fillAndStroke('#ffffff', '#e5e5e5');
      doc.rect(cx, y, cardW, 3).fill(c.color);
      useBold().fontSize(7.8).fillColor('#525252').text(c.label, cx + 10, y + 10, { width: cardW - 20, ellipsis: true, lineBreak: false });
      useBold().fontSize(17).fillColor(c.color).text(c.value, cx + 10, y + 25, { width: cardW - 20, ellipsis: true, lineBreak: false });
      useRegular().fontSize(7.2).fillColor('#737373').text(c.sub, cx + 10, y + 48, { width: cardW - 20, ellipsis: true, lineBreak: false });
      if (c.delta) {
        useBold().fontSize(7).fillColor(c.delta.color).text(c.delta.text, cx + 10, y + 57, { width: cardW - 20, align: 'right', lineBreak: false });
      }
    });
    y += cardH + 14;

    // 멀티 프레임워크 동시 준수 현황 (옵션)
    const fwRows = options.hideFrameworkTable ? [] : options.frameworks ?? [];
    if (fwRows.length > 0) {
      ensureSpace(26 + fwRows.length * 22 + 12);
      useBold().fontSize(9.5).fillColor('#171717').text('멀티 프레임워크 동시 준수 현황', MX, y);
      y += 15;

      // Table Header
      doc.rect(MX, y, CONTENT_W, 20).fill('#111111');
      useBold().fontSize(7.8).fillColor('#ffffff');
      doc.text('프레임워크', MX + 8, y + 6, { lineBreak: false });
      doc.text('충족', MX + 175, y + 6, { width: 32, align: 'right', lineBreak: false });
      doc.text('임박', MX + 210, y + 6, { width: 32, align: 'right', lineBreak: false });
      doc.text('미충족', MX + 245, y + 6, { width: 36, align: 'right', lineBreak: false });
      doc.text('준수율 추이 바', MX + 292, y + 6, { lineBreak: false });
      doc.text('준수율', MX + 410, y + 6, { width: 45, align: 'right', lineBreak: false });
      doc.text('7일 증감', MX + 460, y + 6, { width: 48, align: 'right', lineBreak: false });
      y += 20;

      fwRows.forEach((fw, idx) => {
        ensureSpace(22);
        doc.rect(MX, y, CONTENT_W, 21).fill(idx % 2 === 0 ? '#ffffff' : '#fafafa');
        doc.moveTo(MX, y + 21).lineTo(PAGE_W - MX, y + 21).lineWidth(0.5).strokeColor('#e5e5e5').stroke();

        useBold().fontSize(8.2).fillColor('#111111').text(fw.shortName, MX + 8, y + 6, { width: 120, ellipsis: true, lineBreak: false });
        useRegular().fontSize(7.2).fillColor('#737373').text(fw.jurisdiction, MX + 128, y + 7, { width: 45, lineBreak: false });
        useRegular().fontSize(8).fillColor('#047857').text(String(fw.passCount), MX + 175, y + 6, { width: 32, align: 'right', lineBreak: false });
        doc.fillColor('#b45309').text(String(fw.warnCount), MX + 210, y + 6, { width: 32, align: 'right', lineBreak: false });
        doc.fillColor('#b91c1c').text(String(fw.failCount), MX + 245, y + 6, { width: 36, align: 'right', lineBreak: false });

        // Progress bar
        const barX = MX + 292;
        const barW = 110;
        const barY = y + 7.5;
        doc.roundedRect(barX, barY, barW, 6, 3).fill('#e5e5e5');
        const fillW = Math.max(0, Math.min(barW, (fw.complianceRate / 100) * barW));
        if (fillW > 0) doc.roundedRect(barX, barY, fillW, 6, 3).fill(rateColor(fw.complianceRate));

        useBold().fontSize(8.3).fillColor(rateColor(fw.complianceRate)).text(`${fw.complianceRate}%`, MX + 410, y + 6, { width: 45, align: 'right', lineBreak: false });
        const fd = formatDeltaText(fw.delta, '%p', false);
        if (fd) {
          useBold().fontSize(7.3).fillColor(fd.color).text(fd.text, MX + 458, y + 6.5, { width: 50, align: 'right', lineBreak: false });
        } else {
          useRegular().fontSize(7.3).fillColor('#a3a3a3').text('-', MX + 458, y + 6.5, { width: 50, align: 'right', lineBreak: false });
        }
        y += 21;
      });
      y += 12;
    }

    // =========================================================================
    // 3. ISMS-P 3대 영역별 준수 현황
    // =========================================================================
    drawSectionHeading('3', options.domainHeading ?? 'ISMS-P 영역별 준수 현황');
    ensureSpace(22 + summary.domainSummaries.length * 24 + 10);

    doc.rect(MX, y, CONTENT_W, 20).fill('#111111');
    useBold().fontSize(7.8).fillColor('#ffffff');
    doc.text('ISMS-P 영역', MX + 8, y + 6, { lineBreak: false });
    doc.text('적용/전체', MX + 175, y + 6, { width: 48, align: 'right', lineBreak: false });
    doc.text('충족', MX + 226, y + 6, { width: 32, align: 'right', lineBreak: false });
    doc.text('임박', MX + 260, y + 6, { width: 32, align: 'right', lineBreak: false });
    doc.text('미충족', MX + 294, y + 6, { width: 36, align: 'right', lineBreak: false });
    doc.text('구성 비율', MX + 340, y + 6, { lineBreak: false });
    doc.text('준수율', MX + 462, y + 6, { width: 45, align: 'right', lineBreak: false });
    y += 20;

    summary.domainSummaries.forEach((d, idx) => {
      ensureSpace(24);
      doc.rect(MX, y, CONTENT_W, 23).fill(idx % 2 === 0 ? '#ffffff' : '#fafafa');
      doc.moveTo(MX, y + 23).lineTo(PAGE_W - MX, y + 23).lineWidth(0.5).strokeColor('#e5e5e5').stroke();

      useBold().fontSize(8.2).fillColor('#111111').text(d.domain, MX + 8, y + 7, { width: 165, ellipsis: true, lineBreak: false });
      useRegular().fontSize(8).fillColor('#404040').text(`${d.applicable}/${d.total}`, MX + 175, y + 7, { width: 48, align: 'right', lineBreak: false });
      doc.fillColor('#047857').text(String(d.pass), MX + 226, y + 7, { width: 32, align: 'right', lineBreak: false });
      doc.fillColor('#b45309').text(String(d.warn), MX + 260, y + 7, { width: 32, align: 'right', lineBreak: false });
      doc.fillColor('#b91c1c').text(String(d.fail + d.partial), MX + 294, y + 7, { width: 36, align: 'right', lineBreak: false });

      // Stacked bar
      const sbX = MX + 340;
      const sbW = 115;
      const sbY = y + 8.5;
      const denom = Math.max(1, d.applicable);
      doc.roundedRect(sbX, sbY, sbW, 6, 3).fill('#e5e5e5');
      let sx = sbX;
      const segs = [
        { count: d.pass, color: '#10b981' },
        { count: d.warn, color: '#f59e0b' },
        { count: d.fail + d.partial, color: '#ef4444' },
        { count: d.unknown ?? 0, color: '#8b5cf6' },
      ];
      for (const seg of segs) {
        const w = (seg.count / denom) * sbW;
        if (w > 0.3) {
          doc.rect(sx, sbY, Math.min(w, sbX + sbW - sx), 6).fill(seg.color);
          sx += w;
        }
      }

      useBold().fontSize(8.4).fillColor(rateColor(d.complianceRate)).text(`${d.complianceRate}%`, MX + 462, y + 7, { width: 45, align: 'right', lineBreak: false });
      y += 23;
    });
    y += 14;

    // =========================================================================
    // 4. 우선 보완 과제 (FAIL / PARTIAL / WARN 카드 + UNKNOWN 요약표)
    // =========================================================================
    const sevOrder: Record<string, number> = { CRITICAL: 0, HIGH: 1, MEDIUM: 2, LOW: 3 };
    const statusOrder: Record<string, number> = { FAIL: 0, PARTIAL: 1, WARN: 2 };
    const priorityItems = evaluation.results
      .filter((r) => r.status === 'FAIL' || r.status === 'PARTIAL' || r.status === 'WARN')
      .sort((a, b) => (statusOrder[a.status] ?? 9) - (statusOrder[b.status] ?? 9) || (sevOrder[a.severity] ?? 9) - (sevOrder[b.severity] ?? 9));

    drawSectionHeading('4', '우선 보완 과제 (미충족 · 만료임박)', `총 ${priorityItems.length}건`, 105);

    if (priorityItems.length === 0) {
      ensureSpace(30);
      doc.roundedRect(MX, y, CONTENT_W, 28, 5).fillAndStroke('#ecfdf5', '#a7f3d0');
      useBold().fontSize(8.8).fillColor('#047857').text('현재 미충족 또는 만료임박 항목이 없습니다.', MX + 12, y + 9);
      y += 38;
    } else {
      for (const item of priorityItems) {
        const st = STATUS_STYLE[item.status];
        const sv = SEV_STYLE[item.severity] ?? SEV_STYLE.LOW;
        const innerW = CONTENT_W - 24;
        const laws = item.lawReferences.map((l) => `${l.lawName} ${l.article}`).join(', ') || '-';
        const reasonText = `판정 사유: ${item.reason}`;
        const lawText = `법령 근거: ${laws}`;
        const remText = `보완 권고: ${item.remediation.action}`;

        useRegular().fontSize(8);
        const hReason = doc.heightOfString(reasonText, { width: innerW, lineGap: 1.5 });
        const hLaw = doc.heightOfString(lawText, { width: innerW, lineGap: 1.5 });
        const hRem = doc.heightOfString(remText, { width: innerW, lineGap: 1.5 });
        const cardTotalH = 26 + hReason + hLaw + hRem + 18;

        ensureSpace(cardTotalH + 8);
        doc.roundedRect(MX, y, CONTENT_W, cardTotalH, 5).lineWidth(0.7).fillAndStroke('#ffffff', '#e5e5e5');
        doc.rect(MX, y, 3.5, cardTotalH).fill(st.text);

        let px = MX + 12;
        px += drawPill(px, y + 8, STATUS_LABEL[item.status], st.bg, st.text, st.border, 7) + 5;
        px += drawPill(px, y + 8, item.severity, sv.bg, sv.text, undefined, 7) + 6;
        useBold().fontSize(8.6).fillColor('#111111').text(`(${item.ismspControlCode}) ${item.title}`, px, y + 9.5, {
          width: MX + CONTENT_W - 12 - px,
          ellipsis: true,
          lineBreak: false,
        });

        let ty = y + 27;
        useRegular().fontSize(8).fillColor('#404040').text(reasonText, MX + 12, ty, { width: innerW, lineGap: 1.5 });
        ty += hReason + 3;
        doc.fillColor('#525252').text(lawText, MX + 12, ty, { width: innerW, lineGap: 1.5 });
        ty += hLaw + 3;
        useBold().fontSize(8).fillColor('#111111').text(remText, MX + 12, ty, { width: innerW, lineGap: 1.5 });

        y += cardTotalH + 7;
      }
    }

    const unknownItems = evaluation.results.filter((r) => r.status === 'UNKNOWN');
    if (unknownItems.length > 0) {
      y += 6;
      const drawUnknownHeader = () => {
        doc.rect(MX, y, CONTENT_W, 18).fill('#f4f4f5');
        useBold().fontSize(7.6).fillColor('#262626');
        doc.text('코드', MX + 8, y + 5, { width: 42, lineBreak: false });
        doc.text('통제항목', MX + 54, y + 5, { width: 220, lineBreak: false });
        doc.text('누락 / 만료 사유', MX + 280, y + 5, { width: CONTENT_W - 288, lineBreak: false });
        y += 18;
      };
      ensureSpace(44);
      useBold().fontSize(9.5).fillColor('#6d28d9').text(`판정 불가 (UNKNOWN · 입력/갱신 필요) — ${unknownItems.length}건`, MX, y);
      y += 14;
      drawUnknownHeader();

      unknownItems.forEach((item, idx) => {
        useRegular().fontSize(7.6);
        const h1 = doc.heightOfString(item.title, { width: 218 });
        const h2 = doc.heightOfString(item.reason, { width: CONTENT_W - 288 });
        const rh = Math.max(17, h1, h2) + 6;
        ensureSpace(rh, drawUnknownHeader);
        doc.rect(MX, y, CONTENT_W, rh).fill(idx % 2 === 0 ? '#ffffff' : '#fafafa');
        doc.moveTo(MX, y + rh).lineTo(PAGE_W - MX, y + rh).lineWidth(0.4).strokeColor('#e5e5e5').stroke();
        useBold().fontSize(7.5).fillColor('#6d28d9').text(item.ismspControlCode, MX + 8, y + 4, { width: 42, lineBreak: false });
        useRegular().fontSize(7.6).fillColor('#171717').text(item.title, MX + 54, y + 4, { width: 218 });
        doc.fillColor('#525252').text(item.reason, MX + 280, y + 4, { width: CONTENT_W - 288 });
        y += rh;
      });
      y += 10;
    }

    // =========================================================================
    // 5. 전체 통제항목 판정 목록 (정렬 테이블)
    // =========================================================================
    const drawAllHeader = () => {
      doc.rect(MX, y, CONTENT_W, 19).fill('#111111');
      useBold().fontSize(7.6).fillColor('#ffffff');
      doc.text('상태', MX + 8, y + 5.5, { width: 58, lineBreak: false });
      doc.text('코드', MX + 70, y + 5.5, { width: 42, lineBreak: false });
      doc.text('심각도', MX + 116, y + 5.5, { width: 56, lineBreak: false });
      doc.text('통제항목명', MX + 176, y + 5.5, { width: CONTENT_W - 184, lineBreak: false });
      y += 19;
    };

    drawSectionHeading('5', '전체 통제항목 판정 목록', `총 ${evaluation.results.length}건`, 80);
    ensureSpace(40);
    drawAllHeader();

    evaluation.results.forEach((item, idx) => {
      useRegular().fontSize(7.8);
      const titleH = doc.heightOfString(item.title, { width: CONTENT_W - 184 });
      const rh = Math.max(18, titleH + 6);
      ensureSpace(rh, drawAllHeader);

      doc.rect(MX, y, CONTENT_W, rh).fill(idx % 2 === 0 ? '#ffffff' : '#fafafa');
      doc.moveTo(MX, y + rh).lineTo(PAGE_W - MX, y + rh).lineWidth(0.4).strokeColor('#e5e5e5').stroke();

      const st = STATUS_STYLE[item.status];
      drawPill(MX + 6, y + (rh - 13) / 2, STATUS_LABEL[item.status], st.bg, st.text, st.border, 6.5);
      useBold().fontSize(7.6).fillColor('#171717').text(item.ismspControlCode, MX + 70, y + 5, { width: 42, lineBreak: false });
      useRegular().fontSize(7.3).fillColor('#525252').text(item.severity, MX + 116, y + 5.5, { width: 56, lineBreak: false });
      useRegular().fontSize(7.8).fillColor('#171717').text(item.title, MX + 176, y + 5, { width: CONTENT_W - 184 });
      y += rh;
    });

    // =========================================================================
    // 6. 적용 법령 기준일 및 면책 고지
    // =========================================================================
    y += 10;
    const lawBoxH = 22 + lawBaselines.length * 13 + 32;
    ensureSpace(lawBoxH + 30);
    drawSectionHeading('6', '적용 법령 기준일 및 면책 고지');
    useRegular().fontSize(7.8).fillColor('#404040');
    for (const law of lawBaselines) {
      ensureSpace(14);
      doc.text(`- ${law.lawName} : ${law.currentVersion} (시행일 ${law.effectiveDate}, 모드 ${law.sourceMode})`, MX + 6, y, {
        width: CONTENT_W - 12,
      });
      y = doc.y + 2;
    }
    y += 6;
    const discText =
      '면책 고지: 본 리포트는 정형화된 내부 현황 데이터와 등록된 법령 규칙을 기반으로 자동 생성된 자체 점검 참고 자료이며, 법률 자문 또는 공인 인증심사기관(KISA 등)의 공식 심사 결과를 대체하지 않습니다. Claude AI 분석 코멘트는 익명화된 집계 수치를 기반으로 작성된 보조 의견이며 최종 판단은 담당자가 검토합니다.';
    useRegular().fontSize(7.3);
    const discH = doc.heightOfString(discText, { width: CONTENT_W - 20, lineGap: 1.5 }) + 14;
    ensureSpace(discH);
    doc.roundedRect(MX, y, CONTENT_W, discH, 5).fillAndStroke('#f4f4f5', '#d4d4d4');
    doc.fillColor('#525252').text(discText, MX + 10, y + 7, { width: CONTENT_W - 20, lineGap: 1.5 });

    // =========================================================================
    // Running Header (page 2+) & Footer (all pages)
    // =========================================================================
    const range = doc.bufferedPageRange();
    for (let i = range.start; i < range.start + range.count; i += 1) {
      doc.switchToPage(i);
      const pageNum = i - range.start + 1;
      if (pageNum > 1) {
        useBold().fontSize(7.5).fillColor('#111111').text(options.reportTitle ?? 'AuditPulse 진단 리포트', MX, 20, { lineBreak: false });
        useRegular()
          .fontSize(7.5)
          .fillColor('#737373')
          .text(`${evaluation.companyName}  |  ${evaluation.executedAt.slice(0, 10)}`, MX, 20, {
            width: CONTENT_W,
            align: 'right',
            lineBreak: false,
          });
        doc.moveTo(MX, 34).lineTo(PAGE_W - MX, 34).lineWidth(0.5).strokeColor('#e5e5e5').stroke();
      }
      doc.moveTo(MX, FOOTER_Y - 6).lineTo(PAGE_W - MX, FOOTER_Y - 6).lineWidth(0.5).strokeColor('#e5e5e5').stroke();
      useRegular()
        .fontSize(7.3)
        .fillColor('#737373')
        .text(`AuditPulse  ·  평가 ID ${evaluation.id}`, MX, FOOTER_Y, { lineBreak: false });
      useRegular()
        .fontSize(7.3)
        .fillColor('#737373')
        .text(`${pageNum} / ${range.count}`, MX, FOOTER_Y, { width: CONTENT_W, align: 'right', lineBreak: false });
    }

    doc.end();
  });
}
