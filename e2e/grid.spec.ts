import { test, expect } from '@playwright/test';

test.describe('Album Grid E2E Tests', () => {
  test('renders homepage and verifies no console or image 400 errors occur', async ({
    page,
  }) => {
    const consoleErrors: string[] = [];
    const failedImageUrls: string[] = [];

    // Listen for uncaught console errors
    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        consoleErrors.push(msg.text());
      }
    });

    // Listen for 400/500 image optimization failures
    page.on('response', (response) => {
      if (response.url().includes('/_next/image') && response.status() >= 400) {
        failedImageUrls.push(`${response.status()} - ${response.url()}`);
      }
    });

    await page.goto('/');

    // Verify main page elements render
    await expect(page.locator('h1')).toBeVisible();

    // Verify no service worker ReferenceError or image 400 errors occurred
    const refErrors = consoleErrors.filter((err) =>
      err.includes('_ref is not defined')
    );
    expect(
      refErrors,
      'Service Worker should not throw _ref ReferenceError'
    ).toEqual([]);
    expect(
      failedImageUrls,
      'No Next.js image proxy 400 errors should occur'
    ).toEqual([]);
  });

  test('submits a username and renders mocked ListenBrainz album grid and links', async ({
    page,
  }) => {
    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];
    const failedImageUrls: string[] = [];

    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        consoleErrors.push(msg.text());
      }
    });
    page.on('pageerror', (err) => {
      pageErrors.push(err.message);
    });
    page.on('response', (response) => {
      if (response.url().includes('/_next/image') && response.status() >= 400) {
        failedImageUrls.push(`${response.status()} - ${response.url()}`);
      }
    });

    await page.route('**/api/albums*', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          albums: [
            {
              name: 'Sick Scenes',
              artist: {
                name: 'Los Campesinos!',
                mbid: 'e1194e66-e4f0-4351-9d26-ac95df530d0c',
              },
              imageUrl: '',
              mbid: '98e51301-f705-4c6d-a11e-07fa8874c483',
              mbidType: 'release-group',
              playcount: 242,
            },
          ],
          spotify: {
            '98e51301-f705-4c6d-a11e-07fa8874c483':
              'https://open.spotify.com/album/123',
          },
        }),
      });
    });

    await page.route('**/api/spotify-link*', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ spotifyUrl: null }),
      });
    });

    await page.route('**/_vercel/**', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/javascript',
        body: '',
      });
    });

    await page.goto('/');
    await page.getByPlaceholder('ListenBrainz Username').fill('paddez');
    await page.getByRole('button', { name: 'Generate Grid' }).click();

    const grid = page.getByTestId('album-grid-container');
    await expect(grid).toBeVisible();
    await expect(grid.getByText('Sick Scenes')).toHaveAttribute(
      'href',
      'https://musicbrainz.org/release-group/98e51301-f705-4c6d-a11e-07fa8874c483'
    );
    await expect(grid.getByText('Los Campesinos!')).toHaveAttribute(
      'href',
      'https://musicbrainz.org/artist/e1194e66-e4f0-4351-9d26-ac95df530d0c'
    );

    expect(failedImageUrls).toEqual([]);
    expect(pageErrors).toEqual([]);
    expect(
      consoleErrors.filter(
        (err) =>
          !err.includes('Failed to load resource') &&
          !err.includes('FirebaseError') &&
          !err.includes('Failed to fetch remote config')
      )
    ).toEqual([]);
  });
});
