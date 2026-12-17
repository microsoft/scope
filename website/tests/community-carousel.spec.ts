// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { expect, test } from '@playwright/test';

test.beforeEach(async ({ page }) => {
	await page.route('https://api.github.com/repos/microsoft/scope/contributors?anon=0&per_page=100', (route) =>
		route.fulfill({ contentType: 'application/json', body: '[]' }),
	);
	await page.clock.install({ time: new Date('2026-12-10T00:00:00Z') });
	await page.clock.pauseAt(new Date('2026-12-10T00:00:01Z'));
});

test('articles and talks each rotate after a full reading interval', async ({ page }) => {
	await page.emulateMedia({ reducedMotion: 'no-preference' });

	for (const name of ['Articles', 'Talks']) {
		await page.goto('/scope/');
		const carousel = page.getByRole('region', { name, exact: true });
		const slides = carousel.locator('[data-carousel-slide]');
		await carousel.scrollIntoViewIfNeeded();
		await page.mouse.move(0, 0);
		await expect(carousel).toHaveAttribute('data-rotating', 'true');
		const initialHeight = await carousel.evaluate((element) => element.getBoundingClientRect().height);

		// The first slide stays readable for the complete twelve seconds.
		await expect(slides.nth(0)).toBeVisible();
		await page.clock.fastForward(11_999);
		await expect(slides.nth(0)).toBeVisible();
		await page.clock.fastForward(1);
		await expect(slides.nth(1)).toBeVisible();
		await expect(slides.nth(0)).toHaveAttribute('inert', '');
		await expect(carousel.locator('[data-carousel-announcement]')).toBeEmpty();
		expect(await carousel.evaluate((element) => element.getBoundingClientRect().height)).toBe(initialHeight);
	}
});

test('hover pauses rotation and offscreen content does not advance', async ({ page }) => {
	await page.emulateMedia({ reducedMotion: 'no-preference' });
	await page.goto('/scope/');
	const carousel = page.getByRole('region', { name: 'Articles', exact: true });
	const first = carousel.locator('[data-carousel-slide]').first();
	await carousel.scrollIntoViewIfNeeded();
	await carousel.hover();
	await expect(carousel).toHaveAttribute('data-rotating', 'false');
	await page.clock.fastForward(24_000);
	await expect(first).toBeVisible();

	// Leaving hover starts a fresh interval rather than catching up missed slides.
	await page.mouse.move(0, 0);
	await expect(carousel).toHaveAttribute('data-rotating', 'true');
	await page.clock.fastForward(12_000);
	await expect(first).not.toBeVisible();
	await page.getByRole('heading', { level: 1 }).scrollIntoViewIfNeeded();
	await expect(carousel).toHaveAttribute('data-rotating', 'false');
	await page.clock.fastForward(24_000);
	await expect(carousel.locator('[data-carousel-position]')).toHaveText(/^2 \//);
});

test('Pause persists and Play explicitly restarts rotation', async ({ page }) => {
	await page.emulateMedia({ reducedMotion: 'no-preference' });
	await page.goto('/scope/');
	const carousel = page.getByRole('region', { name: 'Talks', exact: true });
	const toggle = carousel.locator('[data-carousel-toggle]');
	await carousel.scrollIntoViewIfNeeded();
	await toggle.click();
	await expect(toggle).toHaveAccessibleName('Play talks rotation');
	await expect(toggle.locator('[data-carousel-icon="play"]')).toBeVisible();
	await expect(toggle.locator('[data-carousel-icon="pause"]')).not.toBeVisible();
	await toggle.blur();
	await page.mouse.move(0, 0);
	await page.clock.fastForward(24_000);
	await expect(carousel.locator('[data-carousel-slide]').first()).toBeVisible();

	await toggle.click();
	await expect(toggle.locator('[data-carousel-icon="pause"]')).toBeVisible();
	await expect(toggle.locator('[data-carousel-icon="play"]')).not.toBeVisible();
	await toggle.blur();
	await page.mouse.move(0, 0);
	await expect(carousel).toHaveAttribute('data-rotating', 'true');
	await page.clock.fastForward(12_000);
	await expect(carousel.locator('[data-carousel-slide]').nth(1)).toBeVisible();
});

test('keyboard browsing stops rotation, preserves focus, and wraps through every group', async ({ page }) => {
	await page.emulateMedia({ reducedMotion: 'no-preference' });
	await page.goto('/scope/');
	const carousel = page.getByRole('region', { name: 'Articles', exact: true });
	const slides = carousel.locator('[data-carousel-slide]');
	const next = carousel.getByRole('button', { name: 'Next articles', exact: true });
	const titles = carousel.locator('.community-article__title');
	const activeTitles = carousel.locator('[data-carousel-slide]:not([inert]) .community-article__title');
	const initialTitles = await activeTitles.allTextContents();
	const groupCount = await slides.count();
	const seenTitles: string[] = [];

	// Only the active slide is keyboard-accessible, and manual navigation does not steal focus.
	await activeTitles.first().focus();
	await expect(carousel.getByRole('button', { name: 'Play articles rotation' })).toBeVisible();
	await next.focus();
	for (let index = 0; index < groupCount; index += 1) {
		seenTitles.push(...await activeTitles.allTextContents());
		await page.keyboard.press('Enter');
		await expect(next).toBeFocused();
	}
	expect(seenTitles).toEqual(await titles.allTextContents());
	expect(new Set(seenTitles).size).toBe(seenTitles.length);
	expect(await activeTitles.allTextContents()).toEqual(initialTitles);
	await expect(carousel.locator('[data-carousel-announcement]')).toHaveText(`Articles: 1 of ${groupCount}`);

	await carousel.getByRole('button', { name: 'Previous articles', exact: true }).click();
	await expect(slides.last()).toBeVisible();
	await expect(page.getByRole('region', { name: 'Talks', exact: true }).locator('[data-carousel-position]'))
		.toHaveText(/^1 \//);
});

test('reduced motion disables autoplay, including when the preference changes', async ({ page }) => {
	await page.goto('/scope/');
	const carousel = page.getByRole('region', { name: 'Talks', exact: true });
	await carousel.scrollIntoViewIfNeeded();
	await page.mouse.move(0, 0);
	await expect(carousel.getByRole('button', { name: 'Play talks rotation' })).toBeVisible();
	await page.clock.fastForward(24_000);
	await expect(carousel.locator('[data-carousel-slide]').first()).toBeVisible();

	// A later preference change must also stop a carousel that was already playing.
	await page.emulateMedia({ reducedMotion: 'no-preference' });
	const toggle = carousel.locator('[data-carousel-toggle]');
	await toggle.click();
	await toggle.blur();
	await page.mouse.move(0, 0);
	await expect(carousel).toHaveAttribute('data-rotating', 'true');
	await page.emulateMedia({ reducedMotion: 'reduce' });
	await expect(toggle).toHaveAccessibleName('Play talks rotation');
	await page.clock.fastForward(24_000);
	await expect(carousel.locator('[data-carousel-slide]').first()).toBeVisible();
});

test('background tabs pause rotation until the page is visible again', async ({ page }) => {
	await page.emulateMedia({ reducedMotion: 'no-preference' });
	await page.goto('/scope/');
	const carousel = page.getByRole('region', { name: 'Articles', exact: true });
	await carousel.scrollIntoViewIfNeeded();
	await page.mouse.move(0, 0);
	await expect(carousel).toHaveAttribute('data-rotating', 'true');

	// Emulate the browser's visibility signal without depending on window-manager focus.
	await page.evaluate(() => {
		Object.defineProperty(document, 'hidden', { configurable: true, value: true });
		document.dispatchEvent(new Event('visibilitychange'));
	});
	await expect(carousel).toHaveAttribute('data-rotating', 'false');
	await page.clock.fastForward(24_000);
	await expect(carousel.locator('[data-carousel-slide]').first()).toBeVisible();
	await page.evaluate(() => {
		delete (document as { hidden?: boolean }).hidden;
		document.dispatchEvent(new Event('visibilitychange'));
	});
	await expect(carousel).toHaveAttribute('data-rotating', 'true');
	await page.clock.fastForward(12_000);
	await expect(carousel.locator('[data-carousel-slide]').nth(1)).toBeVisible();
});

test('articles slide vertically and talks horizontally, reversing without reduced-motion animation', async ({ page }) => {
	await page.emulateMedia({ reducedMotion: 'no-preference' });
	await page.goto('/scope/');

	for (const [name, axis] of [['Articles', 'y'], ['Talks', 'x']] as const) {
		const carousel = page.getByRole('region', { name, exact: true });
		const active = carousel.locator('[data-carousel-slide]:not([inert])');
		const next = carousel.getByRole('button', { name: `Next ${name.toLowerCase()}`, exact: true });
		const previous = carousel.getByRole('button', { name: `Previous ${name.toLowerCase()}`, exact: true });
		const initialHeight = await carousel.evaluate((element) => element.getBoundingClientRect().height);

		// The chevrons must match the movement axis, not always point left and right.
		for (const control of [previous, next]) {
			const icon = await control.locator('svg path').evaluate((path: SVGPathElement) => {
				const { width, height } = path.getBBox();
				return { width, height };
			});
			if (axis === 'y') expect(icon.width).toBeGreaterThan(icon.height);
			else expect(icon.height).toBeGreaterThan(icon.width);
		}

		// Freeze each real browser animation halfway through to inspect rendered movement.
		const midpoint = () => active.evaluate((slide) => {
			const animation = slide.getAnimations()[0];
			const duration = animation?.effect?.getTiming().duration;
			if (!animation || typeof duration !== 'number') throw new Error('Missing slide transition');
			animation.pause();
			animation.currentTime = duration / 2;
			const style = getComputedStyle(slide);
			const transform = new DOMMatrix(style.transform);
			return { x: transform.m41, y: transform.m42, opacity: Number(style.opacity) };
		});

		await next.click();
		const forward = await midpoint();
		expect(forward[axis]).toBeGreaterThan(0);
		expect(forward[axis === 'x' ? 'y' : 'x']).toBe(0);
		expect(forward.opacity).toBeGreaterThan(0);
		expect(forward.opacity).toBeLessThan(1);
		await expect(carousel.locator('[data-carousel-slide]').first()).toHaveAttribute('inert', '');

		await previous.click();
		expect((await midpoint())[axis]).toBeLessThan(0);
		expect(await carousel.evaluate((element) => element.getBoundingClientRect().height)).toBe(initialHeight);

		// Preference changes cancel movement in progress and keep subsequent changes instant.
		await page.emulateMedia({ reducedMotion: 'reduce' });
		await next.click();
		expect(await carousel.locator('[data-carousel-slide]').evaluateAll((slides) =>
			slides.flatMap((slide) => slide.getAnimations()).length,
		)).toBe(0);
		await page.emulateMedia({ reducedMotion: 'no-preference' });
	}
});

test.describe('touch navigation', () => {
	test.use({ hasTouch: true });

	test('compact icon controls retain generous touch targets without horizontal overflow', async ({ page }) => {
		await page.goto('/scope/');
		const carousel = page.getByRole('region', { name: 'Talks', exact: true });
		const next = carousel.getByRole('button', { name: 'Next talks', exact: true });
		for (const button of await carousel.getByRole('button').all()) {
			const target = await button.boundingBox();
			expect(target?.width).toBeGreaterThanOrEqual(44);
			expect(target?.height).toBeGreaterThanOrEqual(44);
		}
		await next.tap();
		await expect(carousel.locator('[data-carousel-slide]').nth(1)).toBeVisible();
		expect(await page.evaluate(() =>
			document.documentElement.scrollWidth <= document.documentElement.clientWidth,
		)).toBe(true);
	});
});

test.describe('without JavaScript', () => {
	test.use({ javaScriptEnabled: false });

	test('latest content and links remain usable without nonfunctional controls', async ({ page }) => {
		await page.goto('/scope/');
		const community = page.locator('.scope-community');
		await expect(community.locator('.community-article:visible')).toHaveCount(3);
		await expect(community.locator('.community-talk:visible')).toHaveCount(1);
		await expect(community.getByRole('button')).toHaveCount(0);
		await expect(community.getByRole('link', { name: 'See all articles' }))
			.toHaveAttribute('href', '/scope/community/articles/');
		await expect(community.getByRole('link', { name: 'See all talks' }))
			.toHaveAttribute('href', '/scope/community/talks/');
		await expect(community.locator('.community-talk__watch img:visible')).toHaveAttribute('src', /^\/scope\/_astro\//);
	});
});
