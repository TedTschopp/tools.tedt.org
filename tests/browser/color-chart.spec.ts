import { expect, test } from '@playwright/test';

test.beforeEach(async ({ page }) => {
    await page.route('https://api.color.pizza/**', async route => {
        const values = new URL(route.request().url()).searchParams.get('values') || '';
        await route.fulfill({
            headers: { 'access-control-allow-origin': '*' },
            json: {
                colors: values.split(',').map(hex => ({
                    name: `Test ${hex}`,
                    requestedHex: `#${hex}`,
                })),
            },
        });
    });
});

test('defaults to the contrast strip and restores an explicit split specimen choice', async ({ page }) => {
    await page.goto('/color-chart.html?c=00A9E0', { waitUntil: 'domcontentloaded' });
    const selector = page.getByLabel('Swatch specimen');
    const swatch = page.locator('.color-box.swatch-base');
    const specimen = swatch.locator('.swatch-type-preview');
    const proof = swatch.getByRole('group', { name: 'Black and white text contrast' });

    await expect(selector).toHaveValue('contrast-strip');
    await expect(page.locator('.color-box')).toHaveCount(11);
    await expect(specimen).toBeVisible();
    await expect(specimen).toContainText('Hb Mp Éñ');
    await expect(proof.locator('[data-ink="black"]')).toContainText('7.75:1');
    await expect(proof.locator('[data-ink="white"]')).toContainText('Below AA');
    await expect(proof.locator('.swatch-split-only').first()).toBeHidden();

    const swatchName = swatch.getByRole('button', { name: 'Test 00A9E0' });
    const details = page.getByLabel('Swatch details');
    await swatchName.press('Enter');
    await expect(details).toBeVisible();
    await expect(details).toContainText('0, 169, 224');
    await expect(details).toContainText('100, 25, 0, 12');

    await selector.selectOption('split-specimen');
    await expect(specimen).toBeHidden();
    await expect(proof.locator('[data-ink="black"] .swatch-letter')).toBeVisible();
    await expect(proof.locator('[data-ink="white"] .swatch-letter')).toBeVisible();
    await expect(proof.locator('[data-ink="white"] .swatch-ink-sample')).toHaveCSS('color', 'rgb(255, 255, 255)');

    await page.getByLabel('Swatch font').selectOption('serif');
    await expect(proof.locator('[data-ink="black"] .swatch-ink-sample')).toHaveCSS('font-family', 'serif');
    await expect(swatchName).toHaveAttribute('aria-pressed', 'true');
    await expect(details).toBeVisible();

    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(selector).toHaveValue('split-specimen');
    await expect(proof.locator('[data-ink="black"] .swatch-letter')).toBeVisible();
    await selector.selectOption('contrast-strip');
    await expect(specimen).toBeVisible();
});

test('classifies the unrounded ratio near the AA text contrast threshold', async ({ page }) => {
    // White on this swatch has about 4.4976:1 contrast.
    await page.goto('/color-chart.html?c=6E7978', { waitUntil: 'domcontentloaded' });
    const white = page.locator('.color-box.swatch-base [data-ink="white"]');
    await expect(white.locator('[data-ink-ratio]')).toHaveText('<4.50:1');
    await expect(white.locator('[data-ink-verdict]')).toHaveText('Large only');
});
