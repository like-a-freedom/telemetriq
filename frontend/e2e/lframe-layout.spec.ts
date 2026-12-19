import { expect, test } from '@playwright/test';

test('LFrame keeps every metric inside the frame without text collisions', async ({ page }) => {
    await page.goto('/?e2e');
    const result = await page.evaluate(async () => {
        const rendererPath = '/src/modules/layouts/lframeLayout.ts';
        const templatesPath = '/src/modules/templateConfigs.ts';
        const fontsPath = '/src/modules/trailRunFonts.ts';
        const { renderLFrameLayout } = await import(rendererPath);
        const { getTemplateConfig } = await import(templatesPath);
        const { ensureTrailRunFonts } = await import(fontsPath);
        await ensureTrailRunFonts();
        const metrics = [
            { label: 'Pace', value: '120:59', unit: 'min/km' },
            { label: 'Heart Rate', value: '199', unit: 'bpm' },
            { label: 'Distance', value: '12345.6', unit: 'km' },
            { label: 'Time', value: '123:59:59', unit: '' },
            { label: 'Power', value: '1999', unit: 'W' },
        ];
        const configurations = [
            { fontSizePercent: 1 },
            { fontSizePercent: 2.4 },
            { fontSizePercent: 8 },
            {
                fontSizePercent: 4.8,
                valueSizeMultiplier: 6,
                labelSizeMultiplier: 1.2,
                labelLetterSpacing: 0.2,
                lineSpacing: 1.8,
            },
            {
                fontSizePercent: 0.8,
                valueSizeMultiplier: 0.5,
                labelSizeMultiplier: 0.25,
                labelLetterSpacing: 0,
                lineSpacing: 0.8,
                labelStyle: 'hidden',
            },
        ];
        const failures: string[] = [];
        let cases = 0;
        for (const [w, h] of [[320, 180], [320, 568], [360, 640], [640, 360], [884, 151], [1080, 1080], [1080, 1920], [1920, 1080], [3840, 2160]]) {
            for (let mask = 1; mask < 32; mask++) {
                for (const overrides of configurations) {
                    const canvas = document.createElement('canvas');
                    canvas.width = w!;
                    canvas.height = h!;
                    const ctx = canvas.getContext('2d')!;
                    const boxes: { text: string; left: number; right: number; top: number; bottom: number }[] = [];
                    const opOrder: string[] = [];
                    const origStroke = ctx.strokeText.bind(ctx);
                    ctx.strokeText = (text, x, y) => {
                        opOrder.push(`S:${text}`);
                        origStroke(text, x, y);
                    };
                    ctx.fillText = (text, x, y) => {
                        opOrder.push(`F:${text}`);
                        const bounds = ctx.measureText(text);
                        boxes.push({ text, left: x - bounds.actualBoundingBoxLeft, right: x + bounds.actualBoundingBoxRight,
                            top: y - bounds.actualBoundingBoxAscent, bottom: y + bounds.actualBoundingBoxDescent });
                    };
                    const enabled = metrics.filter((_, index) => mask & (1 << index));
                    const config = { ...getTemplateConfig('l-frame'), ...overrides };
                    renderLFrameLayout(ctx, enabled, {}, w, h, config);
                    const id = `${w}x${h}/${mask}/${config.fontSizePercent}`;
                    const expectedText = enabled.reduce((count, metric) =>
                        count + (config.labelStyle === 'hidden' ? 0 : metric.label.length) + 1 + (metric.unit ? 1 : 0), 0);
                    if (boxes.length !== expectedText) failures.push(`${id}: missing text (${boxes.length}/${expectedText})`);
                    // Verify every label fits within its column's availableWidth (84% of columnWidth).
                    const shortSide = Math.min(w!, h!);
                    const padding = shortSide * 0.065;
                    const rows = w! <= h! ? Math.ceil(enabled.length / 3) : Math.ceil(enabled.length / 6);
                    const columns = Math.ceil(enabled.length / rows);
                    const availableWidth = ((w! - padding * 2) / columns) * 0.84;
                    let boxIndex = 0;
                    for (const metric of enabled) {
                        if (config.labelStyle !== 'hidden') {
                            const labelBoxes = boxes.slice(boxIndex, boxIndex + metric.label.length);
                            const labelWidth = Math.max(...labelBoxes.map(b => b.right)) - Math.min(...labelBoxes.map(b => b.left));
                            if (labelWidth > availableWidth + 1.5) {
                                failures.push(`${id}: label overflow ${metric.label} (${labelWidth.toFixed(1)}>${availableWidth.toFixed(1)})`);
                            }
                            boxIndex += metric.label.length;
                        }
                        boxIndex += 1 + (metric.unit ? 1 : 0);
                    }
                    if (config.textShadow && config.labelStyle !== 'hidden') {
                        let seenFillForMetric = false;
                        for (const op of opOrder) {
                            if (op.startsWith('F:') && op.length === 3) seenFillForMetric = true;
                            else if (op.startsWith('F:') && op.length > 3) seenFillForMetric = false;
                            else if (seenFillForMetric && op.startsWith('S:') && op.length === 3) {
                                failures.push(`${id}: stroke after fill in label (${op})`);
                                break;
                            }
                        }
                    }
                    for (let i = 0; i < boxes.length; i++) {
                        const a = boxes[i]!;
                        if (a.left < 0 || a.top < 0 || a.right > w! || a.bottom > h!) failures.push(`${id}: outside ${a.text}`);
                        for (const b of boxes.slice(i + 1)) {
                            if (a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top) {
                                failures.push(`${id}: collision ${a.text}/${b.text}`);
                            }
                        }
                    }
                    cases++;
                }
            }
        }
        return { cases, failures };
    });
    expect(result.cases).toBe(1395);
    expect(result.failures).toEqual([]);
});
