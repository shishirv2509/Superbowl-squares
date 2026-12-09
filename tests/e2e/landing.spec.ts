import { test, expect } from '@playwright/test'

test('landing page has an organizer sign-in link to /admin', async ({ page }) => {
  await page.goto('/')
  await expect(page.getByRole('heading', { name: 'Scan your QR code to join' })).toBeVisible()
  const link = page.getByRole('link', { name: 'Organizer sign-in' })
  await expect(link).toHaveAttribute('href', '/admin')
  await link.click()
  await expect(page).toHaveURL(/\/admin$/)
})
