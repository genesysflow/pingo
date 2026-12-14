import { test, expect, type Browser } from '@playwright/test';
import { signup, createSpace, invite, accept } from './helpers';

async function joinPresenters(browser: Browser) {
  const contexts = await Promise.all(
    [1440, 1000].map((width) =>
      browser.newContext({
        permissions: ['microphone'],
        viewport: { width, height: 900 },
      }),
    ),
  );
  for (const context of contexts)
    await context.addInitScript(() => {
      localStorage.setItem('pingo-sound-checked', 'true');
      localStorage.setItem(
        'pingo-audio',
        JSON.stringify({ suppression: 'Off', studio: false, microphone: 'default', speaker: 'default' }),
      );
      let captures = 0;
      navigator.mediaDevices.getDisplayMedia = async () => {
        captures++;
        const canvas = document.createElement('canvas');
        canvas.width = captures === 1 ? 1280 : 720;
        canvas.height = captures === 1 ? 720 : 1280;
        const ctx = canvas.getContext('2d')!;
        const draw = () => {
          ctx.fillStyle = '#242427';
          ctx.fillRect(0, 0, canvas.width, canvas.height);
          ctx.fillStyle = 'white';
          ctx.font = '32px sans-serif';
          ctx.fillText(`Readable shared text ${Date.now()}`, 100, 100);
        };
        draw();
        const stream = canvas.captureStream(15);
        const video = stream.getVideoTracks()[0];
        const timer = setInterval(() => {
          if (video.readyState === 'ended') clearInterval(timer);
          else draw();
        }, 100);
        if (captures === 2) {
          const audio = new AudioContext();
          const destination = audio.createMediaStreamDestination();
          stream.addTrack(destination.stream.getAudioTracks()[0]);
        }
        return stream;
      };
    });
  const [alice, bob] = await Promise.all(contexts.map((c) => c.newPage()));
  try {
    await signup(alice, 'ShareAlice');
    await signup(bob, 'ShareBob');
    await createSpace(alice);
    await accept(bob, await invite(alice));
    await alice.getByRole('button', { name: /^(Start a call|Join call)$/ }).click();
    await bob.getByRole('button', { name: /^(Start a call|Join call)$/ }).click();
    await expect(alice.locator('.stage-tile')).toHaveCount(2);
    await expect(bob.getByText('Connecting…', { exact: true })).toHaveCount(0);
    return { contexts, alice, bob };
  } catch (error) {
    await Promise.all(contexts.map((c) => c.close()));
    throw error;
  }
}

test('screen annotations stay aligned and share controls reset between shares', async ({ browser }) => {
  const { contexts, alice, bob } = await joinPresenters(browser);
  try {
    await alice.getByRole('button', { name: 'Share your screen', exact: true }).click();
    const video = bob.getByLabel('Shared screen', { exact: true });
    await expect.poll(() => video.evaluate((node: HTMLVideoElement) => node.videoWidth)).toBeGreaterThan(0);
    await bob.locator('.shared-screen').focus();
    await bob.keyboard.press('Enter');
    await expect(bob.locator('.share-pointer')).toBeVisible();
    await expect(alice.locator('.share-pointer')).toBeVisible();
    await expect(alice.locator('.shared-screen')).not.toHaveAttribute('data-share-mid', '');

    const frame = bob.locator('.share-frame');
    const bounds = (await frame.boundingBox())!;
    expect(bounds.width / bounds.height).toBeCloseTo(16 / 9, 2);
    await bob.mouse.move(bounds.x + bounds.width * 0.25, bounds.y + bounds.height * 0.75);
    const remotePointer = alice.locator('.share-pointer').filter({ hasText: 'ShareBob' });
    await expect.poll(() => remotePointer.evaluate((node) => parseFloat(node.style.left))).toBeCloseTo(25, 0);
    await expect.poll(() => remotePointer.evaluate((node) => parseFloat(node.style.top))).toBeCloseTo(75, 0);

    await bob.getByRole('button', { name: 'Draw on screen', exact: true }).click();
    await bob.mouse.move(bounds.x + bounds.width * 0.2, bounds.y + bounds.height * 0.4);
    await bob.mouse.down();
    await bob.mouse.move(bounds.x + bounds.width * 0.7, bounds.y + bounds.height * 0.65, { steps: 120 });
    await bob.mouse.up();
    await expect(bob.locator('.annotation-stroke').first()).toBeVisible();
    const remoteStroke = alice.locator('.annotation-stroke').first();
    await expect(remoteStroke).toBeVisible();
    expect(await remoteStroke.evaluate((node) => getComputedStyle(node).stroke)).toBe('rgb(255, 204, 51)');

    // The sharer's outgoing mid must also update: their marks need to reach viewers.
    await alice.locator('.shared-screen').focus();
    await alice.keyboard.press('Enter');
    await expect(bob.locator('.share-pointer').filter({ hasText: 'ShareAlice' })).toBeVisible();

    await bob.getByRole('button', { name: 'Zoom in', exact: true }).click();
    await expect.poll(async () => (await frame.boundingBox())!.width).toBeGreaterThan(bounds.width * 1.2);
    expect(await bob.locator('.shared-screen').evaluate((node) => node.scrollWidth > node.clientWidth)).toBe(
      true,
    );
    await bob.getByRole('button', { name: 'Fit shared screen', exact: true }).click();
    await expect.poll(async () => (await frame.boundingBox())!.width).toBeCloseTo(bounds.width, 0);
    await bob.getByRole('button', { name: 'Expand shared screen', exact: true }).click();
    await expect.poll(async () => (await frame.boundingBox())!.width).toBeGreaterThan(bounds.width);
    await bob.keyboard.press('Escape');
    await expect(bob.getByRole('button', { name: 'Expand shared screen', exact: true })).toBeVisible();
    await expect(frame).toBeVisible();

    for (const participant of [alice, bob]) {
      await participant.getByRole('button', { name: 'Zoom in', exact: true }).click();
      await participant.getByRole('button', { name: 'Draw on screen', exact: true }).click();
      await participant.getByRole('button', { name: 'Expand shared screen', exact: true }).click();
      await expect(participant.locator('.stage-tile').first()).toBeHidden();
    }
    await alice.getByRole('button', { name: 'Stop sharing', exact: true }).click();
    for (const participant of [alice, bob]) {
      await expect(participant.locator('.shared-screen')).toHaveCount(0);
      await expect(participant.locator('.stage-tile').first()).toBeVisible();
    }
    await alice.getByRole('button', { name: 'Share your screen', exact: true }).click();
    await expect.poll(() => video.evaluate((node: HTMLVideoElement) => node.videoWidth)).toBeGreaterThan(0);
    for (const participant of [alice, bob]) {
      await expect(
        participant.getByRole('button', { name: 'Expand shared screen', exact: true }),
      ).toHaveAttribute('aria-pressed', 'false');
      await expect(participant.getByRole('button', { name: 'Fit shared screen', exact: true })).toHaveText(
        'Fit',
      );
      await expect(participant.getByRole('button', { name: 'Point on screen', exact: true })).toHaveAttribute(
        'aria-pressed',
        'true',
      );
      await expect(participant.locator('.stage-tile').first()).toBeVisible();
    }
  } finally {
    await Promise.all(contexts.map((c) => c.close()));
  }
});

test('presenters switch sources and viewers choose between simultaneous shares', async ({ browser }) => {
  const { contexts, alice, bob } = await joinPresenters(browser);
  try {
    await alice.getByRole('button', { name: 'Share your screen', exact: true }).click();
    await expect(bob.getByText('ShareAlice’s screen')).toBeVisible();
    await expect(alice.getByText(/No shared audio/)).toBeVisible();
    await expect(bob.getByRole('group', { name: 'Share mode' })).toHaveCount(0);
    const video = bob.getByLabel('Shared screen', { exact: true });
    const portrait = () => video.evaluate((v: HTMLVideoElement) => v.videoHeight > v.videoWidth);
    const firstCapture = await alice
      .locator('.share-frame video')
      .evaluateHandle((v: HTMLVideoElement) => (v.srcObject as MediaStream).getVideoTracks()[0]);
    // Cancel once, then use the regular synthetic picker to select a portrait source.
    await alice.evaluate(() => {
      const capture = navigator.mediaDevices.getDisplayMedia;
      navigator.mediaDevices.getDisplayMedia = async () => {
        navigator.mediaDevices.getDisplayMedia = capture;
        throw new DOMException('Picker dismissed', 'NotAllowedError');
      };
    });
    const change = alice.getByRole('button', { name: 'Switch source' });
    await change.click();
    await expect(alice.getByText('Still sharing your original screen.')).toBeVisible();
    expect(await firstCapture.evaluate((track) => track.readyState)).toBe('live');
    await change.click();
    await expect.poll(portrait).toBe(true);
    await expect(alice.getByText(/Sharing audio/)).toBeVisible();
    expect(await firstCapture.evaluate((track) => track.readyState)).toBe('ended');

    await bob.getByRole('button', { name: 'Share your screen', exact: true }).click();
    const picker = bob.getByRole('combobox', { name: 'Screen to view' });
    await expect(picker.locator('option:checked')).toHaveText('ShareAlice’s screen');
    await picker.selectOption({ label: 'Your screen' });
    await expect(bob.getByRole('group', { name: 'Share mode' })).toBeVisible();
    await expect.poll(portrait).toBe(false);
    await picker.selectOption({ label: 'ShareAlice’s screen' });
    await expect.poll(portrait).toBe(true);
    // A picker can return after Stop sharing. Its result must never restart capture.
    const finishPicker = await alice.evaluateHandle(() => {
      const capture = navigator.mediaDevices.getDisplayMedia;
      let finish!: () => void;
      let track: MediaStreamTrack;
      navigator.mediaDevices.getDisplayMedia = async () => {
        const stream = await capture();
        track = stream.getVideoTracks()[0];
        await new Promise<void>((resolve) => {
          finish = resolve;
        });
        return stream;
      };
      return () => {
        finish();
        return track;
      };
    });
    await change.click();
    await expect(change).toBeDisabled();
    await alice.getByRole('button', { name: 'Stop sharing', exact: true }).click();
    const discardedCapture = await finishPicker.evaluateHandle((finish) => finish());
    await expect.poll(() => discardedCapture.evaluate((track) => track.readyState)).toBe('ended');
    await expect(alice.getByRole('button', { name: 'Share your screen', exact: true })).toBeVisible();
    await expect(picker).toHaveCount(0);
    await expect(bob.getByText('Your screen', { exact: true })).toBeVisible();
    await expect(bob.getByText('You’re presenting')).toBeVisible();
    await expect.poll(portrait).toBe(false);
  } finally {
    await Promise.all(contexts.map((c) => c.close()));
  }
});
