import transporter, { accountEmail, isEmailConfigured } from '../config/nodemailer.ts';
import {
  buildEmailBannerRow,
  welcomeAppDisplayName,
  welcomeEmailLogoUrl,
} from './send-email.ts';

/** Same orange palette as welcome email (inline styles for clients). */
const COLORS = {
  primary: '#FF6F00',
  primaryDark: '#E65100',
  accentBg: '#FFF3E0',
  pageBg: '#FFF8F0',
  text: '#333333',
  muted: '#555555',
};

export interface ReleaseEmailFeature {
  title: string;
  detail: string;
}

export interface ReleaseEmailOptions {
  to: string;
  userName: string;
  version?: string;
  features?: ReleaseEmailFeature[];
}

/** Default “what’s new” copy for the current product drop. Edit per send. */
export const DEFAULT_RELEASE_FEATURES: ReleaseEmailFeature[] = [
  {
    title: 'Scan your fridge',
    detail:
      "Point your camera at your fridge and watch ingredients appear as you pan across the shelves. It reads packaging labels too, and anything it misses you can snap in a photo or add by hand. Save it all to My Fridge, then tap \"What can I make?\" for meal ideas based on what you have and what you've eaten today. Part of Premium.",
  },
  {
    title: 'New notifications',
    detail:
      'Finishing a workout and unlocking step achievements now come with smooth, animated banners that drop in from the top of the screen.',
  },
  {
    title: 'A fresh look',
    detail:
      'Content now blurs softly as it scrolls under headers, giving the app a cleaner, more polished feel.',
  },
];

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function frontendBase(): string {
  let url = (process.env.FRONTEND_URL || '').trim().replace(/\/$/, '');
  if (url && !/^https?:\/\//i.test(url)) {
    url = `https://${url}`;
  }
  return url || 'https://agile-athletes.expo.app';
}

export function appStoreUrl(): string | null {
  const url = process.env.APP_STORE_URL?.trim();
  return url || null;
}

export function playStoreUrl(): string | null {
  const url = process.env.PLAY_STORE_URL?.trim();
  return url || null;
}

function storeBadgeRow(): string {
  const appStore = appStoreUrl();
  const playStore = playStoreUrl();
  const appStoreBadge = process.env.APP_STORE_BADGE_URL?.trim();
  const playStoreBadge = process.env.PLAY_STORE_BADGE_URL?.trim();

  if (!appStore && !playStore) {
    return `
            <p style="margin: 0 0 8px; font-size: 14px; color: ${COLORS.muted}; text-align: center;">
              Update Agile Athletes from the App Store or Google Play to get the latest features.
            </p>`;
  }

  const parts: string[] = [];

  if (appStore) {
    if (appStoreBadge && /^https:\/\//i.test(appStoreBadge)) {
      parts.push(`
              <a href="${escapeHtml(appStore)}" style="display: inline-block; margin: 6px;">
                <img src="${escapeHtml(appStoreBadge)}" alt="Download on the App Store" height="40"
                     style="height: 40px; width: auto; border: 0;" />
              </a>`);
    } else {
      parts.push(`
              <a href="${escapeHtml(appStore)}"
                 style="background: #111; color: #fff; text-decoration: none; padding: 12px 18px; border-radius: 10px; font-weight: 600; font-size: 14px; display: inline-block; margin: 6px;">
                App Store
              </a>`);
    }
  }

  if (playStore) {
    if (playStoreBadge && /^https:\/\//i.test(playStoreBadge)) {
      parts.push(`
              <a href="${escapeHtml(playStore)}" style="display: inline-block; margin: 6px;">
                <img src="${escapeHtml(playStoreBadge)}" alt="Get it on Google Play" height="40"
                     style="height: 40px; width: auto; border: 0;" />
              </a>`);
    } else {
      parts.push(`
              <a href="${escapeHtml(playStore)}"
                 style="background: #111; color: #fff; text-decoration: none; padding: 12px 18px; border-radius: 10px; font-weight: 600; font-size: 14px; display: inline-block; margin: 6px;">
                Google Play
              </a>`);
    }
  }

  return `
            <p style="text-align: center; margin: 8px 0 0;">
              ${parts.join('\n')}
            </p>`;
}

export function buildReleaseEmailHtml(params: {
  userName: string;
  version?: string;
  features?: ReleaseEmailFeature[];
}): string {
  const appName = welcomeAppDisplayName();
  const safeName = escapeHtml(params.userName?.trim() || 'there');
  const features = params.features?.length ? params.features : DEFAULT_RELEASE_FEATURES;
  const versionLabel = params.version?.trim()
    ? ` <span style="font-weight: 500; opacity: 0.9;">· v${escapeHtml(params.version.trim())}</span>`
    : '';
  const logoUrl = welcomeEmailLogoUrl();
  const logoRow = logoUrl ? buildEmailBannerRow(logoUrl, COLORS.pageBg, appName) : '';
  const appLink = frontendBase();
  const c = COLORS;

  const featureItems = features
    .map(
      (f) => `
              <li style="margin: 0 0 12px;">
                <strong style="color: ${c.primaryDark};">${escapeHtml(f.title)}</strong>
                <br /><span style="color: ${c.muted}; font-size: 14px;">${escapeHtml(f.detail)}</span>
              </li>`
    )
    .join('');

  return `
    <div style="font-family: 'Segoe UI', Tahoma, Geneva, Verdana, sans-serif; line-height: 1.55; color: ${c.text}; max-width: 600px; margin: 0 auto; background-color: ${c.pageBg};">
      <table cellpadding="0" cellspacing="0" border="0" width="100%" style="background-color: #ffffff; border-radius: 15px; overflow: hidden; box-shadow: 0 6px 12px rgba(230, 81, 0, 0.12);">
        ${logoRow}
        <tr>
          <td style="background: linear-gradient(135deg, ${c.primary} 0%, ${c.primaryDark} 100%); text-align: center; padding: 28px;">
            <h1 style="color: white; font-size: 26px; margin: 0;">What's new in ${appName}${versionLabel}</h1>
            <p style="color: rgba(255,255,255,0.92); font-size: 15px; margin: 10px 0 0;">A fresh update is live — update the app to explore</p>
          </td>
        </tr>
        <tr>
          <td style="padding: 32px 28px 20px;">
            <p style="font-size: 17px; margin: 0 0 14px;">Hi <strong style="color: ${c.primaryDark};">${safeName}</strong>,</p>
            <p style="margin: 0 0 20px; color: ${c.muted};">
              We've shipped new features we think you'll love. Open the latest version of ${appName} to try them.
            </p>

            <div style="background: ${c.accentBg}; border-radius: 12px; padding: 18px 20px; border-left: 4px solid ${c.primary}; margin-bottom: 22px;">
              <h2 style="font-size: 16px; color: ${c.primaryDark}; margin: 0 0 12px;">In this update</h2>
              <ul style="margin: 0; padding-left: 18px; font-size: 15px; color: ${c.text};">
                ${featureItems}
              </ul>
            </div>

            <p style="margin: 0 0 16px; font-size: 14px; color: ${c.muted}; text-align: center;">
              Already installed? Update from your store. New here? Download below.
            </p>
            ${storeBadgeRow()}

            <p style="text-align: center; margin: 28px 0 0;">
              <a href="${escapeHtml(appLink)}" style="background: linear-gradient(135deg, ${c.primary} 0%, ${c.primaryDark} 100%); color: white; text-decoration: none; padding: 14px 28px; border-radius: 25px; font-weight: 600; display: inline-block;">Open ${escapeHtml(appName)}</a>
            </p>
          </td>
        </tr>
        <tr>
          <td style="padding: 0 28px 28px; font-size: 14px; color: #666;">
            <p style="margin: 0 0 12px;">Stay strong,<br><strong style="color: ${c.primaryDark};">The ${appName} team</strong></p>
            <p style="margin: 0; font-size: 12px; color: #999;">
              You're receiving this because you have an ${escapeHtml(appName)} account with email updates on.
              Turn them off anytime in app settings.
            </p>
          </td>
        </tr>
      </table>
    </div>`;
}

export async function sendReleaseEmail(
  options: ReleaseEmailOptions
): Promise<{ success: boolean; skipped?: boolean; messageId?: string }> {
  const to = options.to?.trim();
  if (!to) return { success: false, skipped: true };
  if (!isEmailConfigured()) {
    console.warn('[email] skipped release — email not configured');
    return { success: false, skipped: true };
  }

  const appName = welcomeAppDisplayName();
  const versionSuffix = options.version?.trim() ? ` (v${options.version.trim()})` : '';
  const displayName = options.userName?.trim() || 'there';

  const info = await transporter.sendMail({
    from: process.env.EMAIL_FROM || accountEmail,
    to,
    subject: `What's new in ${appName}${versionSuffix}`,
    html: buildReleaseEmailHtml({
      userName: displayName,
      version: options.version,
      features: options.features,
    }),
  });

  console.log(`[email] sent release → ${to}`);
  return { success: true, messageId: info.messageId };
}
