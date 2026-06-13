import { z } from 'zod';
import { AREA_ALIASES, EMPLOYMENT_ALIASES, EXPERIENCE_ALIASES, STATUS_LABELS } from './config.js';

export function asyncHandler(handler) {
  return (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);
}

export function badRequest(message, details) {
  const error = new Error(message);
  error.status = 400;
  error.details = details;
  return error;
}

export function parseSchema(schema, value) {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    throw badRequest('Datos inválidos', parsed.error.flatten());
  }
  return parsed.data;
}

export function nullableFilter(value) {
  if (value === undefined || value === null || value === '' || value === 'all') return null;
  return String(value);
}

export function normalizeArea(value) {
  const raw = nullableFilter(value);
  if (!raw) return null;
  return AREA_ALIASES[raw.toLowerCase()] || raw;
}

export function normalizeEmployment(value) {
  const raw = nullableFilter(value);
  if (!raw) return null;
  return EMPLOYMENT_ALIASES[raw.toLowerCase()] || raw;
}

export function normalizeExperience(value) {
  const raw = nullableFilter(value);
  if (!raw) return 'all';
  return EXPERIENCE_ALIASES[raw.toLowerCase()] || raw;
}

export function toNumber(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

export function money(value) {
  if (value === null || value === undefined) return null;
  return Number(value);
}

export function kmFromMeters(value) {
  if (value === null || value === undefined) return null;
  return Number((Number(value) / 1000).toFixed(1));
}

export function ensureImageUrl(url) {
  if (!url) return null;
  if (url.includes('images.unsplash.com') && !url.includes('?')) return `${url}?w=640&q=80&auto=format&fit=crop`;
  return url;
}

export function statusLabel(status) {
  return STATUS_LABELS[status] || status;
}

export function mapJobCard(row) {
  return {
    id: row.job_id,
    title: row.title,
    company: row.company_name,
    area: row.area_name,
    profession: slugArea(row.area_name),
    employmentType: row.employment_type,
    contract: row.employment_type,
    salaryMin: money(row.salary_min),
    salaryMax: money(row.salary_max),
    salaryLabel: row.salary_label,
    publicationBadge: row.publication_badge,
    age: row.publication_badge,
    firstJob: row.first_job,
    zeroExperience: row.zero_experience,
    minYearsExperience: money(row.min_years_experience),
    distanceMeters: money(row.distance_meters),
    distanceKm: kmFromMeters(row.distance_meters),
    pinColor: row.pin_color,
    lat: Number(row.latitude),
    lng: Number(row.longitude),
    imageUrl: ensureImageUrl(row.image_url),
    img: ensureImageUrl(row.image_url),
    flowLabel: row.flow_label
  };
}

export function mapApplication(row) {
  return {
    id: row.application_id || row.id,
    status: row.status,
    statusLabel: statusLabel(row.status),
    matchScore: money(row.match_score),
    compatibilityLabel: row.compatibility_label,
    recruiterSeenAt: row.recruiter_seen_at,
    appliedAt: row.applied_at,
    updatedAt: row.updated_at
  };
}

export function slugArea(area) {
  if (!area) return 'general';
  return area
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/(^-|-$)/g, '');
}

export const uuidSchema = z.string().uuid();

export const emailSchema = z.string().email().max(180);
