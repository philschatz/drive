/**
 * An .xlsx with charts in it, for the importer's Jest test and the chart
 * Playwright spec. ExcelJS writes no charts, so the workbook is written with
 * ExcelJS and the chart parts are then added to the zip, in the shape a Google
 * Sheets export has (seen in a real one, whose data is not here): a 3D stacked
 * bar anchored to one cell of a summary sheet, reading a hidden sheet whose
 * cells are all formulas, its series in an order of its own with one row left
 * out, no cached values, and theme colours with lightness offsets. A doughnut
 * on another sheet is there to be ignored.
 *
 * Every number and name is invented.
 */
import ExcelJS from 'exceljs';
import JSZip from 'jszip';

const NS = [
  'xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart"',
  'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"',
  'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"',
].join(' ');
const XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';

/** A series' `<c:spPr>` fill: a theme colour, optionally made lighter, or a literal one. */
export const themeFill = (name: string, lumOff?: number) =>
  `<a:solidFill><a:schemeClr val="${name}">${lumOff ? `<a:lumOff val="${lumOff}"/>` : ''}</a:schemeClr></a:solidFill>`;
export const rgbFill = (hex: string) => `<a:solidFill><a:srgbClr val="${hex}"/></a:solidFill>`;

export interface SeriesXml {
  /** `c:order`: the stacking position. */
  order: number;
  /** References as the file writes them (`'Chart Data'!$B$4:$D$4`); omitted = left out. */
  values?: string;
  labels?: string;
  name?: string;
  /** A name typed into the chart instead of read from a cell. */
  literalName?: string;
  fill?: string;
}

export function seriesXml(s: SeriesXml, idx: number): string {
  const tx = s.name ? `<c:tx><c:strRef><c:f>${s.name}</c:f></c:strRef></c:tx>`
    : s.literalName ? `<c:tx><c:v>${s.literalName}</c:v></c:tx>` : '';
  return `<c:ser><c:idx val="${idx}"/><c:order val="${s.order}"/>${tx}`
    + (s.fill ? `<c:spPr>${s.fill}</c:spPr>` : '')
    + (s.labels ? `<c:cat><c:strRef><c:f>${s.labels}</c:f></c:strRef></c:cat>` : '')
    + (s.values ? `<c:val><c:numRef><c:f>${s.values}</c:f><c:numCache/></c:numRef></c:val>` : '')
    + '</c:ser>';
}

/** A chart part. `kind`: the plot's element (`bar3DChart`, `barChart`, `lineChart`…). */
export function chartXml(opts: {
  kind?: string; dir?: string; grouping?: string; title?: string; series: SeriesXml[]; extraPlot?: string;
}): string {
  const { kind = 'bar3DChart', dir = 'bar', grouping = 'stacked', title, series, extraPlot = '' } = opts;
  return `${XML}<c:chartSpace ${NS}><c:chart>`
    + (title ? `<c:title><c:tx><c:rich><a:bodyPr/><a:p><a:r><a:t>${title}</a:t></a:r></a:p></c:rich></c:tx></c:title>` : '')
    + `<c:plotArea><c:layout/><c:${kind}><c:barDir val="${dir}"/><c:grouping val="${grouping}"/>`
    + series.map(seriesXml).join('')
    + `<c:axId val="1"/><c:axId val="2"/></c:${kind}>${extraPlot}`
    + '<c:catAx><c:axId val="1"/></c:catAx><c:valAx><c:axId val="2"/></c:valAx>'
    + '</c:plotArea></c:chart></c:chartSpace>';
}

export const doughnutXml = (ref: string) =>
  `${XML}<c:chartSpace ${NS}><c:chart><c:plotArea><c:doughnutChart><c:varyColors val="1"/>`
  + seriesXml({ order: 0, values: ref }, 0)
  + '<c:holeSize val="50"/></c:doughnutChart></c:plotArea></c:chart></c:chartSpace>';

/** A drawing part holding one chart, anchored to one cell (0-based), as Google writes it. */
export function drawingXml(col: number, row: number): string {
  return `${XML}<xdr:wsDr xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing" ${NS}>`
    + `<xdr:oneCellAnchor><xdr:from><xdr:col>${col}</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>${row}</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:from>`
    + '<xdr:ext cx="5715000" cy="3533775"/>'
    + '<xdr:graphicFrame><xdr:nvGraphicFramePr><xdr:cNvPr id="1" name="Chart 1"/><xdr:cNvGraphicFramePr/></xdr:nvGraphicFramePr>'
    + '<xdr:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/></xdr:xfrm>'
    + '<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/chart"><c:chart r:id="rId1"/></a:graphicData></a:graphic>'
    + '</xdr:graphicFrame><xdr:clientData fLocksWithSheet="0"/></xdr:oneCellAnchor></xdr:wsDr>';
}

const relsXml = (rels: { id: string; type: string; target: string }[]) =>
  `${XML}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">`
  + rels.map(r => `<Relationship Id="${r.id}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/${r.type}" Target="${r.target}"/>`).join('')
  + '</Relationships>';

/**
 * Add a chart to sheet number `sheetNo` (1-based, in the order the sheets were
 * added) of an xlsx ExcelJS wrote: its drawing, the chart part, and the
 * relationships and content types that tie them to the sheet.
 */
export async function addChart(zip: JSZip, sheetNo: number, n: number, chart: string, at: { col: number; row: number }): Promise<void> {
  zip.file(`xl/charts/chart${n}.xml`, chart);
  zip.file(`xl/drawings/drawing${n}.xml`, drawingXml(at.col, at.row));
  zip.file(`xl/drawings/_rels/drawing${n}.xml.rels`, relsXml([{ id: 'rId1', type: 'chart', target: `../charts/chart${n}.xml` }]));

  const relsPath = `xl/worksheets/_rels/sheet${sheetNo}.xml.rels`;
  const rel = `<Relationship Id="rIdDrawing" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/drawing" Target="../drawings/drawing${n}.xml"/>`;
  const existing = await zip.file(relsPath)?.async('string');
  zip.file(relsPath, existing
    ? existing.replace('</Relationships>', `${rel}</Relationships>`)
    : `${XML}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${rel}</Relationships>`);

  const sheetPath = `xl/worksheets/sheet${sheetNo}.xml`;
  const sheet = await zip.file(sheetPath)!.async('string');
  zip.file(sheetPath, sheet.replace('</worksheet>',
    '<drawing xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" r:id="rIdDrawing"/></worksheet>'));

  const typesPath = '[Content_Types].xml';
  const types = await zip.file(typesPath)!.async('string');
  zip.file(typesPath, types.replace('</Types>',
    `<Override PartName="/xl/drawings/drawing${n}.xml" ContentType="application/vnd.openxmlformats-officedocument.drawing+xml"/>`
    + `<Override PartName="/xl/charts/chart${n}.xml" ContentType="application/vnd.openxmlformats-officedocument.drawingml.chart+xml"/></Types>`));
}

/** The months and categories of the invented budget, and what each cost. */
export const MONTHS = ['Jan', 'Feb', 'Mar'];
export const COSTS: [string, number[]][] = [
  ['Rent', [800, 800, 800]],
  ['Food', [300, 350, 250]],
  ['Not charted', [1, 1, 1]],
  ['Travel', [0, 120, 60]],
  ['Refunds', [-50, 0, -20]],   // negative: stacks left of zero
];
/** The chart's series, in its stacking order, as rows of the Chart Data sheet. */
export const CHART_ROWS = [5, 4, 8, 7];             // Food, Rent, Refunds, Travel; row 6 is left out
export const CHART_TITLE = 'Costs by month';

/** The stacked bar the workbook carries, as a spreadsheet writes it. */
export const budgetChartXml = () => chartXml({
  title: CHART_TITLE,
  series: CHART_ROWS.map((row, i) => ({
    order: i,
    name: `'Chart Data'!$A$${row}`,
    labels: "'Chart Data'!$B$3:$D$3",
    values: `'Chart Data'!$B$${row}:$D$${row}`,
    fill: i === 0 ? themeFill('accent1') : i === 1 ? themeFill('accent2') : i === 2 ? themeFill('accent1', 30000) : rgbFill('0F9D58'),
  })),
});

/**
 * The workbook: `Summary` (the chart, on K20, and a scale in B2), `Month Data`
 * (the numbers), `Chart Data` (hidden: labels in row 3, names in column A,
 * every cell a formula over the other two) and `Pay` (a doughnut).
 * `chart` replaces the bar chart's XML.
 */
export async function chartWorkbook(opts: { chart?: string } = {}): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  const summary = wb.addWorksheet('Summary');
  summary.getCell('A1').value = 'Budget';
  summary.getCell('A2').value = 'Scale';
  summary.getCell('B2').value = 1;

  const data = wb.addWorksheet('Month Data');
  data.getCell('A1').value = 'Category';
  MONTHS.forEach((m, i) => { data.getCell(1, i + 2).value = m; });
  COSTS.forEach(([name, values], r) => {
    data.getCell(r + 2, 1).value = name;
    values.forEach((v, i) => { data.getCell(r + 2, i + 2).value = v; });
  });

  const feed = wb.addWorksheet('Chart Data', { state: 'hidden' });
  feed.getCell('A1').value = 'Feeds the chart';
  const col = (i: number) => String.fromCharCode(66 + i);   // B, C, D
  MONTHS.forEach((_, i) => { feed.getCell(3, i + 2).value = { formula: `'Month Data'!${col(i)}1` } as any; });
  COSTS.forEach((_, r) => {
    feed.getCell(r + 4, 1).value = { formula: `'Month Data'!A${r + 2}` } as any;
    MONTHS.forEach((__, i) => {
      feed.getCell(r + 4, i + 2).value = { formula: `'Month Data'!${col(i)}${r + 2}*Summary!$B$2` } as any;
    });
  });

  const pay = wb.addWorksheet('Pay');
  pay.getCell('A1').value = 'Kept';
  pay.getCell('B1').value = 70;
  pay.getCell('A2').value = 'Taxed';
  pay.getCell('B2').value = 30;

  const zip = await JSZip.loadAsync(await wb.xlsx.writeBuffer());
  await addChart(zip, 1, 1, opts.chart ?? budgetChartXml(), { col: 10, row: 19 });
  await addChart(zip, 4, 2, doughnutXml('Pay!$B$1:$B$2'), { col: 3, row: 0 });
  return zip.generateAsync({ type: 'nodebuffer' });
}
