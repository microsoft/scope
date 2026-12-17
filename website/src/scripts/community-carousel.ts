// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/** Progressively enhance local article/talk slides without persisting visitor state. */
class ScopeCommunityCarousel extends HTMLElement {
	private timer: ReturnType<typeof setTimeout> | undefined;
	private observer: IntersectionObserver | undefined;
	private events: AbortController | undefined;
	private animations: Animation[] = [];

	connectedCallback() {
		const slides = Array.from(this.querySelectorAll<HTMLElement>('[data-carousel-slide]'));
		if (slides.length < 2) return;

		const controls = this.querySelector<HTMLElement>('[data-carousel-controls]');
		const toggle = this.querySelector<HTMLButtonElement>('[data-carousel-toggle]');
		const previous = this.querySelector<HTMLButtonElement>('[data-carousel-previous]');
		const next = this.querySelector<HTMLButtonElement>('[data-carousel-next]');
		const position = this.querySelector<HTMLElement>('[data-carousel-position]');
		const announcement = this.querySelector<HTMLElement>('[data-carousel-announcement]');
		const track = this.querySelector<HTMLElement>('[data-carousel-track]');
		const heading = this.querySelector('h3');
		if (!controls || !toggle || !previous || !next || !position || !announcement || !track || !heading) {
			throw new Error('Missing community carousel slides, controls, or heading');
		}

		this.events = new AbortController();
		const { signal } = this.events;
		const motion = window.matchMedia('(prefers-reduced-motion: reduce)');
		const label = heading.textContent ?? '';
		const axis = this.dataset.direction === 'vertical' ? 'Y' : 'X';
		let playing = !motion.matches;
		let visible = false;
		let hovered = this.matches(':hover');
		let focused = this.contains(document.activeElement);
		let index = slides.findIndex((slide) => !slide.inert);
		if (index < 0) throw new Error('Community carousel has no active slide');

		// Changing slides never moves focus or announces unsolicited automatic updates.
		const show = (step: number, announce = false) => {
			const outgoing = slides[index];
			const direction = step < index ? -1 : 1;
			const nextIndex = (step + slides.length) % slides.length;
			const animate = nextIndex !== index && !motion.matches;
			this.cancelTransition();
			index = nextIndex;
			slides.forEach((slide, slideIndex) => {
				const inactive = slideIndex !== index;
				slide.inert = inactive;
				if (inactive) slide.setAttribute('aria-hidden', 'true');
				else slide.removeAttribute('aria-hidden');
			});
			position.textContent = `${index + 1} / ${slides.length}`;
			if (announce) announcement.textContent = `${label}: ${index + 1} of ${slides.length}`;

			// Animate presentation only; outgoing content is already inert and aria-hidden.
			if (animate) {
				const distance = (axis === 'Y' ? track.clientHeight : track.clientWidth) * direction;
				const options = { duration: 500, easing: 'cubic-bezier(0.4, 0, 0.2, 1)' };
				this.animations = [
					outgoing.animate([
						{ transform: `translate${axis}(0px)`, opacity: 1, visibility: 'visible' },
						{ transform: `translate${axis}(${-distance}px)`, opacity: 0, visibility: 'visible' },
					], options),
					slides[index].animate([
						{ transform: `translate${axis}(${distance}px)`, opacity: 0 },
						{ transform: `translate${axis}(0px)`, opacity: 1 },
					], options),
				];
			}
		};

		// Give readers a full interval after every pause, viewport entry, or manual action.
		const schedule = () => {
			clearTimeout(this.timer);
			const rotating = playing && visible && !hovered && !focused && !document.hidden;
			this.dataset.rotating = String(rotating);
			if (!rotating) return;
			this.timer = setTimeout(() => {
				show(index + 1);
				schedule();
			}, 12_000);
		};

		const updatePlayback = () => {
			const action = `${playing ? 'Pause' : 'Play'} ${label.toLowerCase()} rotation`;
			toggle.dataset.playing = String(playing);
			toggle.setAttribute('aria-label', action);
			toggle.title = action;
			schedule();
		};

		toggle.addEventListener('click', () => {
			playing = !playing;
			updatePlayback();
		}, { signal });
		for (const [button, direction] of [[previous, -1], [next, 1]] as const) {
			button.addEventListener('click', () => {
				playing = false;
				show(index + direction, true);
				updatePlayback();
			}, { signal });
		}
		this.addEventListener('pointerenter', (event) => {
			if (event.pointerType !== 'mouse') return;
			hovered = true;
			schedule();
		}, { signal });
		this.addEventListener('pointerleave', () => {
			hovered = false;
			schedule();
		}, { signal });
		this.addEventListener('focusin', (event) => {
			focused = true;
			// Browsing a link or navigation control requires an explicit Play to restart.
			if (event.target !== toggle) playing = false;
			updatePlayback();
		}, { signal });
		this.addEventListener('focusout', (event) => {
			focused = event.relatedTarget instanceof Node && this.contains(event.relatedTarget);
			schedule();
		}, { signal });
		motion.addEventListener('change', () => {
			if (motion.matches) {
				playing = false;
				this.cancelTransition();
			}
			updatePlayback();
		}, { signal });
		document.addEventListener('visibilitychange', schedule, { signal });
		this.observer = new IntersectionObserver(([entry]) => {
			visible = entry.isIntersecting;
			schedule();
		}, { threshold: 0.25 });
		this.observer.observe(this);
		controls.hidden = false;
		show(index);
		updatePlayback();
	}

	disconnectedCallback() {
		clearTimeout(this.timer);
		this.observer?.disconnect();
		this.events?.abort();
		this.cancelTransition();
	}

	/** Settle interrupted movement before another slide or reduced-motion change. */
	private cancelTransition() {
		for (const animation of this.animations) animation.cancel();
		this.animations = [];
	}
}

customElements.define('scope-community-carousel', ScopeCommunityCarousel);
