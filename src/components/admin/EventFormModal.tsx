import React, { useEffect, useMemo, useState } from 'react';
import { AlertTriangle, Crop, Lock, Trash2, X } from 'lucide-react';
import {
  EVENT_TYPE_OPTIONS,
  getEffectiveEventType,
  isUserEligibleForEventLevel,
  MEDICAL_SUBJECTS,
} from '../../../shared/events';
import { parseAndValidateFlyerUrl } from '../../../shared/flyerUrl';
import { SECURITY_MODE_PRESETS } from '../../../shared/integrity';
import {
  normalizeReadingTimeSeconds,
  READING_TIME_OPTIONS,
} from '../../../shared/liveEngine';
import { normalizePhotoCrop } from '../../../shared/photoCrop';
import {
  parseZoomMeetingUrl,
  sanitizeZoomMeetingDigits,
} from '../../../shared/zoomUrl';
import type {
  EventCoordinatorAssignment,
  EventCoordinatorRole,
  EventType,
  ExaminationSecurityMode,
  PhotoCrop,
  PublicUser,
  QuizEvent,
  QuizStatus,
  ReadingTimeSeconds,
  WebinarPlatform,
  ZoomConfigMode,
} from '../../../shared/types';
import { useAuth } from '../../context/AuthContext';
import { listEventCoordinatorCandidates } from '../../services/eventService';
import { FlyerImage } from '../common/FlyerImage';
import { PhotoFrameCropper } from '../common/PhotoFrameCropper';
import { UserSearchMultiSelect } from './UserSearchMultiSelect';

/**
 * datetime-local inputs use the administrator's local timezone. Persist explicit
 * UTC timestamps so the Cloudflare Worker and all browsers compare the same instant.
 * When editing, convert stored ISO timestamps back to the local input format.
 */
function toDateTimeLocalInput(value: string | null | undefined): string {
  if (!value) return '';
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return value.slice(0, 16);
  const pad = (part: number) => String(part).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function toUtcIsoFromDateTimeLocal(value: string): string {
  if (!value.trim()) return '';
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : '';
}

interface EventFormModalProps {
  initialQuiz: QuizEvent | null;
  quizMasters: PublicUser[];
  onClose: () => void;
  onSave: (payload: Record<string, unknown>, existingId?: string) => Promise<void>;
  onUserCreated?: (user: PublicUser) => void;
}

export function EventFormModal({
  initialQuiz,
  quizMasters,
  onClose,
  onSave,
  onUserCreated,
}: EventFormModalProps) {
  const { user: currentUser } = useAuth();
  const [eventType, setEventType] = useState<EventType>(() => getEffectiveEventType(initialQuiz));
  const [title, setTitle] = useState(initialQuiz?.title ?? '');
  const [shortDescription, setShortDescription] = useState(initialQuiz?.shortDescription ?? '');
  const [organizingCommittee, setOrganizingCommittee] = useState(
    initialQuiz?.organizingCommittee ?? 'IMA MSN National Council 2026'
  );
  const [category, setCategory] = useState(
    initialQuiz?.category ?? MEDICAL_SUBJECTS[0]
  );
  const [competitionScope, setCompetitionScope] = useState<QuizEvent['competitionScope']>(
    initialQuiz?.competitionScope ?? 'NATIONAL_COUNCIL'
  );
  const [stateScope, setStateScope] = useState(initialQuiz?.stateScope ?? '');
  const [collegeScope, setCollegeScope] = useState(initialQuiz?.collegeScope ?? '');
  const [eligibilityCriteria, setEligibilityCriteria] = useState(
    initialQuiz?.eligibilityCriteria ?? 'Undergraduate MBBS students from NMC-recognized colleges'
  );
  const [targetAudience, setTargetAudience] = useState(
    initialQuiz?.targetAudience ?? 'MBBS Students & Interns'
  );
  const [collegeRestrictions, setCollegeRestrictions] = useState(
    initialQuiz?.collegeRestrictions ?? 'All Indian Medical Colleges'
  );
  const [yearRestrictions, setYearRestrictions] = useState(
    initialQuiz?.yearRestrictions ?? 'All MBBS batches'
  );
  const [registrationOpensAt, setRegistrationOpensAt] = useState(
    toDateTimeLocalInput(initialQuiz?.registrationOpensAt)
  );
  const [registrationClosesAt, setRegistrationClosesAt] = useState(
    toDateTimeLocalInput(initialQuiz?.registrationClosesAt)
  );
  const [registrationOpen, setRegistrationOpen] = useState(
    initialQuiz?.registrationOpen ?? true
  );
  const [waitlistEnabled, setWaitlistEnabled] = useState(
    initialQuiz?.waitlistEnabled ?? false
  );
  const [quizStartsAt, setQuizStartsAt] = useState(toDateTimeLocalInput(initialQuiz?.quizStartsAt));
  const [durationMinutes, setDurationMinutes] = useState(
    String(initialQuiz?.durationMinutes ?? 30)
  );
  const [participantCapacity, setParticipantCapacity] = useState(
    String(initialQuiz?.participantCapacity ?? 500)
  );
  const [contactName, setContactName] = useState(initialQuiz?.contactName ?? '');
  const [contactEmail, setContactEmail] = useState(initialQuiz?.contactEmail ?? '');
  const [contactPhone, setContactPhone] = useState(initialQuiz?.contactPhone ?? '');
  const [instructions, setInstructions] = useState(
    initialQuiz?.instructions ??
      'Ensure a stable internet connection. Follow all official event guidelines.'
  );
  const [termsAndConditions, setTermsAndConditions] = useState(
    initialQuiz?.termsAndConditions ??
      'All event decisions are finalized by the IMA MSN National Council 2026 organizing committee.'
  );
  const [flyerUrl, setFlyerUrl] = useState(initialQuiz?.flyer?.originalUrl ?? '');
  const [flyerCrop, setFlyerCrop] = useState<PhotoCrop | undefined>(() =>
    normalizePhotoCrop(initialQuiz?.flyer?.crop)
  );
  const [flyerCropperOpen, setFlyerCropperOpen] = useState(false);
  const [status, setStatus] = useState<QuizStatus>(initialQuiz?.status ?? 'DRAFT');
  const [securityMode, setSecurityMode] = useState<ExaminationSecurityMode>(
    initialQuiz?.config.securityMode ?? initialQuiz?.config.integrityPolicy.securityMode ?? 'ENHANCED'
  );
  const [readingTimeSeconds, setReadingTimeSeconds] = useState<ReadingTimeSeconds>(() =>
    normalizeReadingTimeSeconds(initialQuiz?.config.readingTimeSeconds)
  );

  // Quiz assignments
  const [assignedQuizMasterIds, setAssignedQuizMasterIds] = useState<string[]>(
    initialQuiz?.assignedQuizMasterIds ?? []
  );
  const [quizCoordinatorIds, setQuizCoordinatorIds] = useState<string[]>(
    initialQuiz?.quizCoordinatorIds ?? []
  );

  // Live Streaming / Zoom configuration (shared by BOTH QUIZ and WEBINAR events)
  const initialEventType = getEffectiveEventType(initialQuiz);
  const initialPlatform: WebinarPlatform =
    initialQuiz?.webinarConfig?.platform ?? (initialEventType === 'WEBINAR' ? 'ZOOM' : 'NONE');
  const [webinarPlatform, setWebinarPlatform] = useState<WebinarPlatform>(initialPlatform);
  const [webinarDate, setWebinarDate] = useState(initialQuiz?.webinarConfig?.date ?? '');
  const [webinarStartTime, setWebinarStartTime] = useState(
    initialQuiz?.webinarConfig?.startTime ?? ''
  );
  const [webinarEndTime, setWebinarEndTime] = useState(initialQuiz?.webinarConfig?.endTime ?? '');
  const [webinarJoinUrl, setWebinarJoinUrl] = useState('');
  const [zoomConfigMode, setZoomConfigMode] = useState<ZoomConfigMode>(() => {
    if (initialQuiz?.webinarConfig?.zoomConfigMode) {
      return initialQuiz.webinarConfig.zoomConfigMode;
    }
    if (initialQuiz?.webinarConfig?.externalMeetingId) {
      return 'LINK_EXISTING';
    }
    return 'CONFIGURE_LATER';
  });
  const [zoomMeetingNumber, setZoomMeetingNumber] = useState(
    initialQuiz?.webinarConfig?.externalMeetingId ?? ''
  );
  const [zoomMeetingPassword, setZoomMeetingPassword] = useState('');
  const [zoomMandatory, setZoomMandatory] = useState<boolean>(
    initialQuiz?.webinarConfig?.zoomMandatory ?? false
  );
  const [zoomHostDisplayName, setZoomHostDisplayName] = useState(
    initialQuiz?.webinarConfig?.zoomHostDisplayName ?? ''
  );
  const [zoomParticipantInstructions, setZoomParticipantInstructions] = useState(
    initialQuiz?.webinarConfig?.zoomParticipantInstructions ?? ''
  );
  const [zoomRemoveRequested, setZoomRemoveRequested] = useState(false);
  const [confirmReplaceLive, setConfirmReplaceLive] = useState(false);
  const [webinarHostIds, setWebinarHostIds] = useState<string[]>(
    initialQuiz?.webinarConfig?.hostIds ?? []
  );
  const [webinarSpeakerIds, setWebinarSpeakerIds] = useState<string[]>(
    initialQuiz?.webinarConfig?.speakerIds ?? []
  );
  const [webinarCoordinatorIds, setWebinarCoordinatorIds] = useState<string[]>(
    initialQuiz?.webinarConfig?.coordinatorIds ?? []
  );

  const existingZoomStatus = initialQuiz?.webinarConfig?.zoomMeetingStatus;
  const existingMeetingId = initialQuiz?.webinarConfig?.externalMeetingId ?? '';
  const isExistingZoomLive =
    existingZoomStatus === 'LIVE' || existingZoomStatus === 'STARTING';

  const parsedZoomLink = useMemo(() => {
    if (!webinarJoinUrl.trim()) return null;
    return parseZoomMeetingUrl(webinarJoinUrl.trim());
  }, [webinarJoinUrl]);

  const handleZoomUrlChange = (value: string) => {
    setWebinarJoinUrl(value);
    setZoomRemoveRequested(false);
    const trimmed = value.trim();
    if (!trimmed) return;
    const parsed = parseZoomMeetingUrl(trimmed);
    if (parsed.isValid) {
      if (parsed.meetingNumber) {
        setZoomMeetingNumber(parsed.meetingNumber);
      }
      if (parsed.passcode) {
        setZoomMeetingPassword(parsed.passcode);
      }
    }
  };

  // Offline event configuration
  const [offlineDate, setOfflineDate] = useState(initialQuiz?.offlineConfig?.date ?? '');
  const [offlineStartTime, setOfflineStartTime] = useState(
    initialQuiz?.offlineConfig?.startTime ?? ''
  );
  const [offlineEndTime, setOfflineEndTime] = useState(initialQuiz?.offlineConfig?.endTime ?? '');
  const [venueName, setVenueName] = useState(initialQuiz?.offlineConfig?.venueName ?? '');
  const [venueAddress, setVenueAddress] = useState(initialQuiz?.offlineConfig?.venueAddress ?? '');
  const [venueCity, setVenueCity] = useState(initialQuiz?.offlineConfig?.city ?? '');
  const [venueState, setVenueState] = useState(initialQuiz?.offlineConfig?.state ?? '');
  const [participationFee, setParticipationFee] = useState(
    initialQuiz?.offlineConfig?.participationFee ?? ''
  );
  const [offlineCoordinatorIds, setOfflineCoordinatorIds] = useState<string[]>(
    initialQuiz?.offlineConfig?.coordinatorIds ?? []
  );

  // All org candidates for level-filtered pickers
  const [allUsers, setAllUsers] = useState<PublicUser[]>(quizMasters);
  const [extraQuizMasters, setExtraQuizMasters] = useState<PublicUser[]>([]);
  useEffect(() => {
    let active = true;
    listEventCoordinatorCandidates()
      .then((users) => {
        if (active && users.length > 0) setAllUsers(users);
      })
      .catch(() => {
        // Fallback to quizMasters already provided
      });
    return () => {
      active = false;
    };
  }, []);

  const handleCreatedUser = (created: PublicUser) => {
    setAllUsers((prev) =>
      prev.some((u) => u.id === created.id) ? prev : [...prev, created].sort((a, b) => a.fullName.localeCompare(b.fullName))
    );
    if (created.role === 'QUIZ_MASTER') {
      setExtraQuizMasters((prev) =>
        prev.some((u) => u.id === created.id) ? prev : [...prev, created]
      );
    }
    onUserCreated?.(created);
  };

  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const parsedFlyer = useMemo(() => parseAndValidateFlyerUrl(flyerUrl), [flyerUrl]);

  const previewFlyerMetadata = useMemo(() => {
    if (!parsedFlyer.isValid || parsedFlyer.sourceType === 'NONE') return null;
    return {
      originalUrl: parsedFlyer.originalUrl,
      displayUrl: parsedFlyer.displayUrl,
      fallbackUrl: parsedFlyer.fallbackUrl,
      sourceType: parsedFlyer.sourceType,
      driveFileId: parsedFlyer.driveFileId,
      ...(flyerCrop ? { crop: flyerCrop } : {}),
      updatedAt: Date.now(),
      updatedBy: 'preview',
    };
  }, [parsedFlyer, flyerCrop]);

  const levelCandidates = useMemo(
    () =>
      allUsers.filter((u) =>
        isUserEligibleForEventLevel(u, competitionScope, stateScope, collegeScope)
      ),
    [allUsers, competitionScope, stateScope, collegeScope]
  );

  const combinedQuizMasters = useMemo(() => {
    const map = new Map<string, PublicUser>();
    for (const u of quizMasters) map.set(u.id, u);
    for (const u of extraQuizMasters) map.set(u.id, u);
    return Array.from(map.values()).sort((a, b) => a.fullName.localeCompare(b.fullName));
  }, [quizMasters, extraQuizMasters]);

  const levelQuizMasters = useMemo(() => {
    const filtered = combinedQuizMasters.filter((u) =>
      isUserEligibleForEventLevel(u, competitionScope, stateScope, collegeScope)
    );
    return filtered.length > 0 ? filtered : combinedQuizMasters;
  }, [combinedQuizMasters, competitionScope, stateScope, collegeScope]);

  const allKnownUsers = useMemo(() => {
    const map = new Map<string, PublicUser>();
    for (const u of combinedQuizMasters) map.set(u.id, u);
    for (const u of allUsers) map.set(u.id, u);
    return Array.from(map.values());
  }, [allUsers, combinedQuizMasters]);

  const toggleId = (setter: React.Dispatch<React.SetStateAction<string[]>>, id: string) => {
    setter((prev) => (prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]));
  };

  // Preserve any legacy category when editing an older quiz
  const subjectOptions = useMemo(() => {
    const list: string[] = [...MEDICAL_SUBJECTS];
    if (category && !list.includes(category)) {
      list.unshift(category);
    }
    return list;
  }, [category]);

  const buildCoordinatorDirectory = (): EventCoordinatorAssignment[] => {
    const userById = new Map<string, PublicUser>();
    for (const u of allKnownUsers) userById.set(u.id, u);

    const out: EventCoordinatorAssignment[] = [];
    const pushRole = (ids: string[], role: EventCoordinatorRole, defaultDesignation: string) => {
      for (const id of ids) {
        const u = userById.get(id);
        const existingDir = initialQuiz?.coordinatorDirectory?.find(
          (d) => d.userId === id && d.role === role
        );
        const name = u?.fullName ?? existingDir?.name;
        if (!name) continue;
        out.push({
          userId: id,
          name,
          role,
          designation:
            existingDir?.designation ||
            (u?.role === 'ADMIN'
              ? u.adminStateScope
                ? `${u.adminStateScope} Admin`
                : 'National Council Admin'
              : u?.role === 'QUIZ_MASTER'
                ? 'Quiz Master'
                : defaultDesignation),
          ...(u?.state ? { state: u.state } : existingDir?.state ? { state: existingDir.state } : {}),
          ...(u?.college ? { college: u.college } : existingDir?.college ? { college: existingDir.college } : {}),
        });
      }
    };

    if (eventType === 'QUIZ') {
      pushRole(assignedQuizMasterIds, 'QUIZ_MASTER', 'Quiz Master');
      pushRole(quizCoordinatorIds, 'QUIZ_COORDINATOR', 'Quiz Coordinator');
    } else if (eventType === 'WEBINAR') {
      pushRole(webinarHostIds, 'WEBINAR_HOST', 'Webinar Host');
      pushRole(webinarSpeakerIds, 'WEBINAR_SPEAKER', 'Speaker');
      pushRole(webinarCoordinatorIds, 'WEBINAR_COORDINATOR', 'Webinar Coordinator');
    } else {
      pushRole(offlineCoordinatorIds, 'OFFLINE_COORDINATOR', 'Event Coordinator');
    }
    return out;
  };

  const handleSubmit = async (e: React.FormEvent, overrideStatus?: QuizStatus) => {
    e.preventDefault();
    setError(null);

    if (title.trim().length < 3) {
      setError('Event title must be at least 3 characters.');
      return;
    }
    if (flyerUrl.trim() && !parsedFlyer.isValid) {
      setError(parsedFlyer.error ?? 'Invalid flyer URL.');
      return;
    }
    const isStreamEligible = eventType === 'WEBINAR' || eventType === 'QUIZ';
    if (isStreamEligible && webinarPlatform === 'ZOOM' && !zoomRemoveRequested) {
      if (zoomConfigMode === 'LINK_EXISTING') {
        const cleanedDigits = sanitizeZoomMeetingDigits(zoomMeetingNumber);
        if (webinarJoinUrl.trim()) {
          const parsed = parseZoomMeetingUrl(webinarJoinUrl.trim());
          if (!parsed.isValid) {
            setError(parsed.error ?? 'Please enter a valid Zoom meeting URL.');
            return;
          }
        } else if (!cleanedDigits && !existingMeetingId) {
          setError('Enter a valid Zoom meeting URL (or 9–12 digit Meeting ID), or switch to Configure later.');
          return;
        }
        if (zoomMeetingNumber.trim() && !cleanedDigits) {
          setError('Zoom Meeting ID must contain 9 to 12 digits.');
          return;
        }
      }

      const changingExistingLive =
        isExistingZoomLive &&
        existingMeetingId &&
        ((zoomConfigMode === 'LINK_EXISTING' &&
          sanitizeZoomMeetingDigits(zoomMeetingNumber) &&
          sanitizeZoomMeetingDigits(zoomMeetingNumber) !== existingMeetingId) ||
          zoomConfigMode === 'AUTO_CREATE');
      if (changingExistingLive && !confirmReplaceLive) {
        setError('This Zoom meeting is currently live or starting. Check the confirmation box before replacing it.');
        return;
      }
    }

    if (zoomRemoveRequested && isExistingZoomLive && !confirmReplaceLive) {
      setError('This Zoom meeting is currently live or starting. Check the confirmation box before removing it.');
      return;
    }

    if (
      isStreamEligible &&
      (webinarPlatform === 'YOUTUBE_LIVE' || webinarPlatform === 'OTHER') &&
      webinarJoinUrl.trim()
    ) {
      try {
        const parsed = new URL(webinarJoinUrl.trim());
        if (parsed.protocol !== 'https:') {
          setError('Live streaming URL must use HTTPS.');
          return;
        }
      } catch {
        setError('Please enter a valid HTTPS live streaming URL.');
        return;
      }
    }
    if (eventType === 'OFFLINE') {
      if (!venueName.trim() || !venueCity.trim() || !venueState.trim()) {
        setError('Venue name, city, and state are required for Offline Events.');
        return;
      }
    }

    // Derive quizStartsAt for unified sorting when Webinar or Offline uses date/time fields
    const effectiveStartsAt =
      eventType === 'WEBINAR' && webinarDate
        ? `${webinarDate}T${webinarStartTime || '09:00'}`
        : eventType === 'OFFLINE' && offlineDate
          ? `${offlineDate}T${offlineStartTime || '09:00'}`
          : quizStartsAt;

    const zoomSetup = (() => {
      if (!isStreamEligible) return undefined;
      if (zoomRemoveRequested && existingMeetingId) {
        return {
          action: 'REMOVE' as const,
          confirmReplaceLive: confirmReplaceLive || undefined,
          zoomMandatory: false,
          zoomConfigMode: 'CONFIGURE_LATER' as const,
        };
      }
      if (webinarPlatform !== 'ZOOM') return undefined;

      const meta = {
        zoomMandatory,
        zoomConfigMode,
        zoomHostDisplayName: zoomHostDisplayName.trim() || undefined,
        zoomParticipantInstructions: zoomParticipantInstructions.trim() || undefined,
      };

      if (zoomConfigMode === 'AUTO_CREATE') {
        return {
          action: 'CREATE' as const,
          durationMinutes: Number(durationMinutes) || 60,
          startTimeIso:
            webinarDate && webinarStartTime
              ? `${webinarDate}T${webinarStartTime}:00+05:30`
              : effectiveStartsAt
                ? `${effectiveStartsAt}${effectiveStartsAt.length === 16 ? ':00+05:30' : ''}`
                : undefined,
          replaceExisting: Boolean(existingMeetingId && confirmReplaceLive),
          confirmReplaceLive: confirmReplaceLive || undefined,
          ...meta,
        };
      }

      if (zoomConfigMode === 'LINK_EXISTING') {
        const cleanedDigits = sanitizeZoomMeetingDigits(zoomMeetingNumber);
        if (cleanedDigits || webinarJoinUrl.trim()) {
          return {
            action: 'LINK_EXISTING' as const,
            meetingNumber: cleanedDigits ?? undefined,
            meetingPassword: zoomMeetingPassword.trim() || undefined,
            joinUrl: webinarJoinUrl.trim() || undefined,
            confirmReplaceLive: confirmReplaceLive || undefined,
            ...meta,
          };
        }
      }

      return undefined;
    })();

    setSaving(true);
    try {
      await onSave(
        {
          eventType,
          title,
          shortDescription,
          organizingCommittee,
          category,
          competitionScope,
          stateScope: competitionScope === 'STATE_LEVEL' ? stateScope.trim() : '',
          collegeScope: competitionScope === 'INTERCOLLEGE' ? collegeScope.trim() : '',
          eligibilityCriteria,
          targetAudience,
          collegeRestrictions,
          yearRestrictions,
          registrationOpensAt: toUtcIsoFromDateTimeLocal(registrationOpensAt),
          registrationClosesAt: toUtcIsoFromDateTimeLocal(registrationClosesAt),
          registrationOpen,
          waitlistEnabled,
          quizStartsAt: toUtcIsoFromDateTimeLocal(effectiveStartsAt),
          durationMinutes: Number(durationMinutes) || 30,
          participantCapacity: Number(participantCapacity) || 500,
          contactName,
          contactEmail,
          contactPhone,
          instructions,
          termsAndConditions,
          flyerUrl: flyerUrl.trim(),
          flyerCrop: flyerUrl.trim() ? flyerCrop : undefined,
          removeFlyer: !flyerUrl.trim(),
          status: overrideStatus ?? status,
          securityMode,
          ...(eventType === 'QUIZ' ? { readingTimeSeconds } : {}),
          assignedQuizMasterIds: eventType === 'QUIZ' ? assignedQuizMasterIds : [],
          quizCoordinatorIds: eventType === 'QUIZ' ? quizCoordinatorIds : [],
          coordinatorDirectory: buildCoordinatorDirectory(),
          ...(isStreamEligible
            ? {
                webinarConfig: {
                  platform: zoomRemoveRequested ? 'NONE' : webinarPlatform,
                  date: webinarDate,
                  startTime: webinarStartTime,
                  endTime: webinarEndTime,
                  hostIds: webinarHostIds,
                  speakerIds: webinarSpeakerIds,
                  coordinatorIds: webinarCoordinatorIds,
                  zoomMandatory: webinarPlatform === 'ZOOM' && !zoomRemoveRequested ? zoomMandatory : false,
                  zoomConfigMode:
                    webinarPlatform === 'ZOOM' && !zoomRemoveRequested
                      ? zoomConfigMode
                      : 'CONFIGURE_LATER',
                  zoomHostDisplayName: zoomHostDisplayName.trim(),
                  zoomParticipantInstructions: zoomParticipantInstructions.trim(),
                },
                webinarJoinUrl:
                  !zoomRemoveRequested && webinarJoinUrl.trim()
                    ? webinarJoinUrl.trim()
                    : undefined,
                zoomSetup,
              }
            : {}),
          ...(eventType === 'OFFLINE'
            ? {
                offlineConfig: {
                  date: offlineDate,
                  startTime: offlineStartTime,
                  endTime: offlineEndTime,
                  venueName: venueName.trim(),
                  venueAddress: venueAddress.trim(),
                  city: venueCity.trim(),
                  state: venueState.trim(),
                  participationFee: participationFee.trim(),
                  coordinatorIds: offlineCoordinatorIds,
                },
              }
            : {}),
        },
        initialQuiz?.id
      );
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save event.');
    } finally {
      setSaving(false);
    }
  };

  const labelClass = 'block text-[11px] sm:text-xs font-semibold text-[#5A6870] dark:text-[#A6B1B6]';
  const inputClass =
    'mt-1 w-full min-h-[38px] sm:min-h-[42px] rounded-sm border border-[#111B20]/20 dark:border-[#75838A]/35 bg-[#F4F5EF] dark:bg-[#111B20] px-2.5 sm:px-3 text-[13px] sm:text-sm text-[#111B20] dark:text-[#E8E8DE] placeholder:text-[#5A6870] dark:placeholder:text-[#93A0A6] focus:border-[#0F766E] dark:focus:border-[#66D6CB] focus:outline-none';
  const textareaClass =
    'mt-1 w-full rounded-sm border border-[#111B20]/20 dark:border-[#75838A]/35 bg-[#F4F5EF] dark:bg-[#111B20] p-2.5 sm:p-3 text-[13px] sm:text-sm text-[#111B20] dark:text-[#E8E8DE] placeholder:text-[#5A6870] dark:placeholder:text-[#93A0A6] focus:border-[#0F766E] dark:focus:border-[#66D6CB] focus:outline-none';

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-[#111B20]/70 dark:bg-[#0C1317]/80 p-2 sm:p-4 overflow-y-auto backdrop-blur-sm"
      role="dialog"
      aria-modal="true"
      aria-labelledby="event-modal-title"
    >
      <div className="my-2 sm:my-8 flex max-h-[94vh] sm:max-h-[90vh] w-full max-w-4xl flex-col rounded-sm border border-[#111B20]/20 dark:border-[#75838A]/40 bg-white dark:bg-[#172329] shadow-2xl">
        <div className="flex items-center justify-between border-b border-[#111B20]/15 dark:border-[#75838A]/30 bg-[#EAECE4] dark:bg-[#0C1317] px-3.5 py-3 sm:px-6 sm:py-4">
          <h2 id="event-modal-title" className="text-base sm:text-xl font-bold text-[#111B20] dark:text-[#E8E8DE]">
            {initialQuiz ? 'Edit Event' : 'Create Event'}
          </h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close event form"
            className="inline-flex min-h-[36px] min-w-[36px] sm:min-h-[40px] sm:min-w-[40px] items-center justify-center rounded-sm text-[#5A6870] dark:text-[#93A0A6] hover:bg-white dark:hover:bg-[#172329] hover:text-[#111B20] dark:hover:text-[#E8E8DE]"
          >
            <X className="h-4 w-4 sm:h-5 sm:w-5" aria-hidden="true" />
          </button>
        </div>

        <form onSubmit={(e) => handleSubmit(e)} className="flex-1 overflow-y-auto px-3.5 py-3.5 sm:px-6 sm:py-5 space-y-4 sm:space-y-6">
          {error && (
            <div
              role="alert"
              className="rounded-sm border border-rose-500/40 bg-rose-50 dark:bg-rose-950/35 px-3 py-2.5 sm:px-4 sm:py-3 text-[11px] sm:text-xs font-medium text-rose-800 dark:text-rose-200"
            >
              {error}
            </div>
          )}

          {/* Core Common Fields */}
          <section className="grid grid-cols-1 gap-3 sm:gap-4 sm:grid-cols-2">
            <div>
              <label htmlFor="ev-type" className={labelClass}>
                Event Type *
              </label>
              <select
                id="ev-type"
                value={eventType}
                onChange={(e) => setEventType(e.target.value as EventType)}
                className={`${inputClass} font-semibold`}
              >
                {EVENT_TYPE_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label htmlFor="ev-category" className={labelClass}>
                Subject / Event Category *
              </label>
              <select
                id="ev-category"
                value={category}
                onChange={(e) => setCategory(e.target.value)}
                className={inputClass}
              >
                {subjectOptions.map((subj) => (
                  <option key={subj} value={subj}>
                    {subj}
                  </option>
                ))}
              </select>
            </div>

            <div className="sm:col-span-2">
              <label htmlFor="ev-title" className={labelClass}>
                Event Title *
              </label>
              <input
                id="ev-title"
                type="text"
                required
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder={
                  eventType === 'WEBINAR'
                    ? 'e.g., IMA MSN National Webinar — Clinical ECG Interpretation'
                    : eventType === 'OFFLINE'
                      ? 'e.g., IMA MSN Annual Medical Workshop 2026'
                      : 'e.g., IMA MSN National Council 2026 — Clinical Quiz Prelims'
                }
                className={inputClass}
              />
            </div>

            <div>
              <label htmlFor="ev-committee" className={labelClass}>
                Organizing Committee
              </label>
              <input
                id="ev-committee"
                type="text"
                value={organizingCommittee}
                onChange={(e) => setOrganizingCommittee(e.target.value)}
                className={inputClass}
              />
            </div>

            <div>
              <label htmlFor="ev-scope" className={labelClass}>
                Event Level
              </label>
              <select
                id="ev-scope"
                value={competitionScope}
                onChange={(e) =>
                  setCompetitionScope(e.target.value as QuizEvent['competitionScope'])
                }
                className={inputClass}
              >
                <option value="NATIONAL_COUNCIL">National Council</option>
                <option value="STATE_LEVEL">State Level</option>
                <option value="INTERCOLLEGE">College / Institution Level</option>
              </select>
            </div>

            {competitionScope === 'STATE_LEVEL' && (
              <div className="sm:col-span-2">
                <label htmlFor="ev-state-scope" className={labelClass}>
                  State Council Scope (filters eligible coordinators)
                </label>
                <input
                  id="ev-state-scope"
                  type="text"
                  value={stateScope}
                  onChange={(e) => setStateScope(e.target.value)}
                  placeholder="e.g., Gujarat, Maharashtra, Karnataka"
                  className={inputClass}
                />
              </div>
            )}

            {competitionScope === 'INTERCOLLEGE' && (
              <div className="sm:col-span-2">
                <label htmlFor="ev-college-scope" className={labelClass}>
                  Institution / College Scope (filters eligible coordinators)
                </label>
                <input
                  id="ev-college-scope"
                  type="text"
                  value={collegeScope}
                  onChange={(e) => setCollegeScope(e.target.value)}
                  placeholder="e.g., AIIMS New Delhi"
                  className={inputClass}
                />
              </div>
            )}

            <div className="sm:col-span-2">
              <label htmlFor="ev-short" className={labelClass}>
                Short Description
              </label>
              <input
                id="ev-short"
                type="text"
                value={shortDescription}
                onChange={(e) => setShortDescription(e.target.value)}
                placeholder="One-line summary displayed on event discovery cards"
                className={inputClass}
              />
            </div>
          </section>

          {/* Dynamic Event-Type Configuration Panel */}
          {eventType === 'QUIZ' && (
            <section className="rounded-sm border border-[#0F766E]/30 bg-[#0F766E]/5 dark:bg-[#0F766E]/10 p-3 sm:p-4 space-y-3 sm:space-y-4">
              <h3 className="text-sm sm:text-base font-semibold text-[#111B20] dark:text-[#E8E8DE]">
                Quiz Configuration
              </h3>
              <div className="grid grid-cols-1 gap-3 sm:gap-4 sm:grid-cols-3">
                <div>
                  <label htmlFor="ev-quiz-start" className={labelClass}>
                    Quiz Date &amp; Start Time
                  </label>
                  <input
                    id="ev-quiz-start"
                    type="datetime-local"
                    value={quizStartsAt}
                    onChange={(e) => setQuizStartsAt(e.target.value)}
                    className={inputClass}
                  />
                </div>
                <div>
                  <label htmlFor="ev-duration" className={labelClass}>
                    Duration (minutes)
                  </label>
                  <input
                    id="ev-duration"
                    type="number"
                    min={1}
                    max={360}
                    value={durationMinutes}
                    onChange={(e) => setDurationMinutes(e.target.value)}
                    className={`${inputClass} font-mono`}
                  />
                </div>
                <div>
                  <label htmlFor="ev-reading-time" className={labelClass}>
                    Question Reading Time
                  </label>
                  <select
                    id="ev-reading-time"
                    value={readingTimeSeconds}
                    onChange={(e) =>
                      setReadingTimeSeconds(normalizeReadingTimeSeconds(e.target.value))
                    }
                    className={inputClass}
                  >
                    {READING_TIME_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                  <p className="mt-1 text-[11px] leading-snug text-[#3E4D54] dark:text-[#A6B1B6]">
                    Additional countdown before answering unlocks (does not reduce answering time).
                  </p>
                </div>
              </div>

              <p className="text-[11px] leading-relaxed text-[#3E4D54] dark:text-[#A6B1B6]">
                Exam Integrity: Quiz registrations require the official Examination Integrity &amp;
                Fair-Play consent workflow.
              </p>

              <div className="grid grid-cols-1 gap-3 sm:gap-4 sm:grid-cols-2">
                <UserSearchMultiSelect
                  id="ev-quiz-masters"
                  label="Assign Quiz Master(s)"
                  placeholder="Search Quiz Masters..."
                  candidates={levelQuizMasters}
                  allKnownUsers={allKnownUsers}
                  selectedIds={assignedQuizMasterIds}
                  defaultNewUserRole="QUIZ_MASTER"
                  defaultState={competitionScope === 'STATE_LEVEL' ? stateScope : ''}
                  defaultCollege={competitionScope === 'INTERCOLLEGE' ? collegeScope : ''}
                  defaultDesignation="Quiz Master"
                  currentUser={currentUser}
                  onToggle={(id) => toggleId(setAssignedQuizMasterIds, id)}
                  onUserCreated={handleCreatedUser}
                />
                <UserSearchMultiSelect
                  id="ev-quiz-coordinators"
                  label="Assign Quiz Coordinator(s)"
                  placeholder="Search coordinators..."
                  candidates={levelCandidates}
                  allKnownUsers={allKnownUsers}
                  selectedIds={quizCoordinatorIds}
                  defaultNewUserRole="PARTICIPANT"
                  defaultState={competitionScope === 'STATE_LEVEL' ? stateScope : ''}
                  defaultCollege={competitionScope === 'INTERCOLLEGE' ? collegeScope : ''}
                  defaultDesignation="Quiz Coordinator"
                  currentUser={currentUser}
                  onToggle={(id) => toggleId(setQuizCoordinatorIds, id)}
                  onUserCreated={handleCreatedUser}
                />
              </div>

              <div>
                <p className={labelClass}>Examination security mode</p>
                <div className="mt-2 grid grid-cols-1 gap-2 sm:grid-cols-3">
                  {(['STANDARD', 'ENHANCED', 'STRICT'] as ExaminationSecurityMode[]).map((modeKey) => {
                    const preset = SECURITY_MODE_PRESETS[modeKey];
                    const selected = securityMode === modeKey;
                    return (
                      <button
                        key={modeKey}
                        type="button"
                        onClick={() => setSecurityMode(modeKey)}
                        className={`rounded-sm border px-3 py-2 text-left transition-colors ${
                          selected
                            ? 'border-[#3F6212] dark:border-[#B9D96B] bg-[#B9D96B]/20 dark:bg-[#B9D96B]/10 text-[#111B20] dark:text-[#E8E8DE]'
                            : 'border-[#111B20]/15 dark:border-[#75838A]/35 bg-white dark:bg-[#111B20] text-[#3E4D54] dark:text-[#A6B1B6]'
                        }`}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-xs font-semibold text-[#111B20] dark:text-[#E8E8DE]">
                            {preset.label}
                          </span>
                          {selected && (
                            <span className="text-[10px] font-semibold text-[#3F6212] dark:text-[#B9D96B]">
                              Active
                            </span>
                          )}
                        </div>
                        <p className="mt-0.5 text-[11px] leading-snug">{preset.description}</p>
                      </button>
                    );
                  })}
                </div>
              </div>
            </section>
          )}

          {(eventType === 'QUIZ' || eventType === 'WEBINAR') && (
            <section className="rounded-sm border border-sky-600/30 bg-sky-50/70 dark:bg-sky-950/20 p-3 sm:p-4 space-y-3 sm:space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h3 className="text-sm sm:text-base font-semibold text-[#111B20] dark:text-[#E8E8DE]">
                    Live Streaming / Zoom Configuration
                  </h3>
                  <p className="text-[11px] text-[#3E4D54] dark:text-[#A6B1B6]">
                    {eventType === 'QUIZ'
                      ? 'Optional live Zoom/video broadcast displayed above the quiz screen.'
                      : 'Configure live streaming and protected participant access for this webinar.'}
                  </p>
                </div>
                <div className="flex items-center gap-2">
                  {existingMeetingId && !zoomRemoveRequested ? (
                    <span className="inline-flex items-center gap-1 rounded-sm border border-[#0F766E]/35 bg-[#0F766E]/10 px-2 py-0.5 font-mono text-[11px] font-semibold text-[#0F766E] dark:text-[#66D6CB]">
                      {isExistingZoomLive ? 'LIVE' : 'CONFIGURED'} · {existingMeetingId}
                    </span>
                  ) : (
                    <span className="inline-flex items-center gap-1 text-[11px] font-medium text-[#5A6870] dark:text-[#93A0A6]">
                      <Lock className="h-3 w-3" aria-hidden="true" />
                      {zoomRemoveRequested ? 'Will remove on save' : 'Zoom not configured'}
                    </span>
                  )}
                </div>
              </div>

              <div className="grid grid-cols-1 gap-3 sm:gap-4 sm:grid-cols-3">
                <div>
                  <label htmlFor="ev-web-platform" className={labelClass}>
                    Live streaming platform
                  </label>
                  <select
                    id="ev-web-platform"
                    value={webinarPlatform}
                    onChange={(e) => {
                      const next = e.target.value as WebinarPlatform;
                      setWebinarPlatform(next);
                      setZoomRemoveRequested(false);
                    }}
                    className={inputClass}
                  >
                    <option value="ZOOM">Zoom</option>
                    <option value="YOUTUBE_LIVE">YouTube Live</option>
                    <option value="OTHER">Other platform</option>
                    <option value="NONE">No live streaming</option>
                  </select>
                </div>
                <div>
                  <label htmlFor="ev-web-date" className={labelClass}>
                    {eventType === 'QUIZ' ? 'Meeting Date (optional)' : 'Webinar Date'}
                  </label>
                  <input
                    id="ev-web-date"
                    type="date"
                    value={webinarDate}
                    onChange={(e) => setWebinarDate(e.target.value)}
                    className={inputClass}
                  />
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <div>
                    <label htmlFor="ev-web-start" className={labelClass}>
                      Start Time
                    </label>
                    <input
                      id="ev-web-start"
                      type="time"
                      value={webinarStartTime}
                      onChange={(e) => setWebinarStartTime(e.target.value)}
                      className={inputClass}
                    />
                  </div>
                  <div>
                    <label htmlFor="ev-web-end" className={labelClass}>
                      End Time
                    </label>
                    <input
                      id="ev-web-end"
                      type="time"
                      value={webinarEndTime}
                      onChange={(e) => setWebinarEndTime(e.target.value)}
                      className={inputClass}
                    />
                  </div>
                </div>
              </div>

              {webinarPlatform === 'ZOOM' && !zoomRemoveRequested && (
                <div className="rounded-sm border border-[#0F766E]/30 bg-[#F4F5EF] dark:bg-[#111B20] p-3 sm:p-4 space-y-3.5">
                  <div>
                    <p className={labelClass}>Zoom meeting configuration</p>
                    <div className="mt-2 grid grid-cols-1 gap-2 sm:grid-cols-3">
                      {(
                        [
                          {
                            id: 'LINK_EXISTING' as const,
                            label: 'Enter existing Zoom link',
                            hint: 'Paste a zoom.us URL; ID extracts automatically.',
                          },
                          {
                            id: 'AUTO_CREATE' as const,
                            label: 'Auto-create via portal',
                            hint: 'Uses Server-to-Server OAuth on the backend.',
                          },
                          {
                            id: 'CONFIGURE_LATER' as const,
                            label: 'Configure later',
                            hint: 'Publish now; registrations stay open.',
                          },
                        ] as const
                      ).map((opt) => {
                        const active = zoomConfigMode === opt.id;
                        return (
                          <button
                            key={opt.id}
                            type="button"
                            onClick={() => setZoomConfigMode(opt.id)}
                            className={`rounded-sm border px-3 py-2 text-left transition-colors ${
                              active
                                ? 'border-[#0F766E] dark:border-[#66D6CB] bg-[#0F766E]/10 dark:bg-[#66D6CB]/15 text-[#111B20] dark:text-[#E8E8DE]'
                                : 'border-[#111B20]/15 dark:border-[#75838A]/35 bg-white dark:bg-[#172329] text-[#3E4D54] dark:text-[#A6B1B6]'
                            }`}
                          >
                            <span className="block text-xs font-semibold">{opt.label}</span>
                            <span className="mt-0.5 block text-[11px] leading-snug opacity-85">
                              {opt.hint}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  {zoomConfigMode === 'LINK_EXISTING' && (
                    <div className="space-y-3">
                      <div>
                        <label htmlFor="ev-web-url" className={labelClass}>
                          Zoom meeting URL (HTTPS — private, stored securely on server)
                        </label>
                        <input
                          id="ev-web-url"
                          type="url"
                          value={webinarJoinUrl}
                          onChange={(e) => handleZoomUrlChange(e.target.value)}
                          placeholder={
                            initialQuiz?.webinarConfig?.hasProtectedJoinUrl
                              ? 'Leave blank to keep existing protected link, or paste a new https://zoom.us/j/... URL'
                              : 'https://zoom.us/j/81234567890?pwd=...'
                          }
                          className={`${inputClass} font-mono text-xs`}
                        />
                        {parsedZoomLink && !parsedZoomLink.isValid && (
                          <p className="mt-1 text-[11px] font-medium text-rose-700 dark:text-rose-300">
                            {parsedZoomLink.error}
                          </p>
                        )}
                        {parsedZoomLink?.isValid && (
                          <p className="mt-1 text-[11px] text-[#0F766E] dark:text-[#66D6CB]">
                            Extracted Meeting ID: <strong className="font-mono">{parsedZoomLink.meetingNumber}</strong>
                            {parsedZoomLink.passcode
                              ? ' · Passcode extracted safely (you can override below).'
                              : ' · No passcode found in link (optional — add below if required by Zoom).'}
                          </p>
                        )}
                      </div>

                      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                        <div>
                          <label htmlFor="ev-zoom-mn" className={labelClass}>
                            Meeting ID (9–12 digits — editable)
                          </label>
                          <input
                            id="ev-zoom-mn"
                            type="text"
                            inputMode="numeric"
                            value={zoomMeetingNumber}
                            onChange={(e) => setZoomMeetingNumber(e.target.value)}
                            placeholder="e.g. 812 3456 7890"
                            className={`${inputClass} font-mono text-xs`}
                          />
                        </div>
                        <div>
                          <label htmlFor="ev-zoom-pw" className={labelClass}>
                            Meeting passcode (optional, stored Worker-only)
                          </label>
                          <input
                            id="ev-zoom-pw"
                            type="password"
                            autoComplete="new-password"
                            value={zoomMeetingPassword}
                            onChange={(e) => setZoomMeetingPassword(e.target.value)}
                            placeholder="Leave blank to keep existing or if none"
                            className={`${inputClass} font-mono text-xs`}
                          />
                        </div>
                      </div>
                    </div>
                  )}

                  {zoomConfigMode === 'AUTO_CREATE' && (
                    <p className="rounded-sm border border-[#0F766E]/25 bg-white dark:bg-[#172329] px-3 py-2 text-[11px] leading-relaxed text-[#3E4D54] dark:text-[#A6B1B6]">
                      A Zoom meeting will be automatically created on the server using the
                      configured Server-to-Server OAuth integration when you save this event. No
                      credentials are exposed to browsers.
                    </p>
                  )}

                  {zoomConfigMode === 'CONFIGURE_LATER' && (
                    <p className="rounded-sm border border-amber-500/30 bg-amber-50/70 dark:bg-amber-950/25 px-3 py-2 text-[11px] leading-relaxed text-amber-900 dark:text-amber-200">
                      This event will publish and accept registrations with status{' '}
                      <strong>Zoom not configured</strong>. You can link or auto-create a meeting
                      anytime later without affecting registrations or questions.
                    </p>
                  )}

                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <div>
                      <label htmlFor="ev-zoom-host-name" className={labelClass}>
                        Host / display name (optional)
                      </label>
                      <input
                        id="ev-zoom-host-name"
                        type="text"
                        value={zoomHostDisplayName}
                        onChange={(e) => setZoomHostDisplayName(e.target.value)}
                        placeholder="e.g. IMA MSN Quiz Master"
                        className={inputClass}
                      />
                    </div>
                    <div>
                      <p className={labelClass}>Zoom requirement for live session</p>
                      <div className="mt-1.5 flex items-center gap-4 min-h-[38px]">
                        <label className="inline-flex items-center gap-1.5 text-xs font-medium text-[#111B20] dark:text-[#E8E8DE] cursor-pointer">
                          <input
                            type="radio"
                            name="zoom-mandatory"
                            checked={!zoomMandatory}
                            onChange={() => setZoomMandatory(false)}
                            className="accent-[#0F766E]"
                          />
                          Optional (default)
                        </label>
                        <label className="inline-flex items-center gap-1.5 text-xs font-medium text-[#111B20] dark:text-[#E8E8DE] cursor-pointer">
                          <input
                            type="radio"
                            name="zoom-mandatory"
                            checked={zoomMandatory}
                            onChange={() => setZoomMandatory(true)}
                            className="accent-[#0F766E]"
                          />
                          Mandatory
                        </label>
                      </div>
                    </div>
                  </div>

                  {zoomMandatory && zoomConfigMode === 'CONFIGURE_LATER' && !existingMeetingId && (
                    <div
                      role="alert"
                      className="flex items-start gap-2 rounded-sm border border-amber-500/45 bg-amber-50 dark:bg-amber-950/35 px-3 py-2 text-[11px] text-amber-900 dark:text-amber-200"
                    >
                      <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                      <span>
                        Mandatory Zoom is enabled without a configured meeting. Starting the live
                        session will be blocked until a valid Zoom meeting is added (registration
                        remains open).
                      </span>
                    </div>
                  )}

                  <div>
                    <label htmlFor="ev-zoom-inst" className={labelClass}>
                      Additional Zoom instructions for participants (optional)
                    </label>
                    <textarea
                      id="ev-zoom-inst"
                      rows={2}
                      value={zoomParticipantInstructions}
                      onChange={(e) => setZoomParticipantInstructions(e.target.value)}
                      placeholder="e.g. Keep microphones muted during questions; use headphones for clear audio."
                      className={textareaClass}
                    />
                  </div>

                  {existingMeetingId && (
                    <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[#111B20]/10 dark:border-[#75838A]/25 pt-2.5">
                      <button
                        type="button"
                        onClick={() => {
                          setZoomRemoveRequested(true);
                          setZoomMeetingNumber('');
                          setWebinarJoinUrl('');
                          setZoomMeetingPassword('');
                        }}
                        className="inline-flex items-center gap-1.5 rounded-sm border border-rose-500/40 bg-rose-50 dark:bg-rose-950/30 px-2.5 py-1.5 text-[11px] font-semibold text-rose-800 dark:text-rose-200 hover:bg-rose-100"
                      >
                        <Trash2 className="h-3 w-3" aria-hidden="true" />
                        Remove Zoom configuration
                      </button>
                      <span className="text-[11px] text-[#5A6870] dark:text-[#93A0A6]">
                        Preserves all registrations, questions, results &amp; attendance.
                      </span>
                    </div>
                  )}
                </div>
              )}

              {(zoomRemoveRequested ||
                (isExistingZoomLive &&
                  existingMeetingId &&
                  webinarPlatform === 'ZOOM' &&
                  (zoomConfigMode === 'AUTO_CREATE' ||
                    (zoomConfigMode === 'LINK_EXISTING' &&
                      sanitizeZoomMeetingDigits(zoomMeetingNumber) &&
                      sanitizeZoomMeetingDigits(zoomMeetingNumber) !== existingMeetingId)))) && (
                <div className="rounded-sm border border-rose-500/45 bg-rose-50 dark:bg-rose-950/30 px-3 py-2.5 space-y-2 text-xs text-rose-900 dark:text-rose-200">
                  <p className="font-semibold">
                    {zoomRemoveRequested
                      ? 'Zoom meeting configuration will be removed when you save this event.'
                      : 'You are replacing an active Zoom meeting.'}
                  </p>
                  {isExistingZoomLive && (
                    <label className="inline-flex items-center gap-2 cursor-pointer text-[11px]">
                      <input
                        type="checkbox"
                        checked={confirmReplaceLive}
                        onChange={(e) => setConfirmReplaceLive(e.target.checked)}
                        className="h-3.5 w-3.5 accent-rose-700"
                      />
                      I understand this Zoom meeting is currently live/starting and confirm this change.
                    </label>
                  )}
                  {zoomRemoveRequested && (
                    <button
                      type="button"
                      onClick={() => {
                        setZoomRemoveRequested(false);
                        setZoomMeetingNumber(existingMeetingId);
                      }}
                      className="block text-[11px] font-semibold underline"
                    >
                      Undo removal
                    </button>
                  )}
                </div>
              )}

              {(webinarPlatform === 'YOUTUBE_LIVE' || webinarPlatform === 'OTHER') && (
                <div>
                  <label htmlFor="ev-web-url" className={labelClass}>
                    Streaming URL (HTTPS — visible only to confirmed participants)
                  </label>
                  <input
                    id="ev-web-url"
                    type="url"
                    value={webinarJoinUrl}
                    onChange={(e) => setWebinarJoinUrl(e.target.value)}
                    placeholder={
                      initialQuiz?.webinarConfig?.hasProtectedJoinUrl
                        ? 'Leave blank to keep existing protected link, or paste a new HTTPS URL'
                        : 'https://youtube.com/live/...'
                    }
                    className={`${inputClass} font-mono text-xs`}
                  />
                  {webinarPlatform === 'YOUTUBE_LIVE' && (
                    <p className="mt-1 text-[11px] text-amber-800 dark:text-amber-300">
                      Note: YouTube Live does not supply automated per-participant attendance logs.
                      Use manual attendance marking or verified CSV import after the session.
                    </p>
                  )}
                </div>
              )}

              {webinarPlatform === 'NONE' && (
                <p className="text-[11px] text-[#5A6870] dark:text-[#93A0A6]">
                  No live video stream attached. This {eventType === 'QUIZ' ? 'quiz' : 'event'} runs
                  entirely inside the IMA MSN portal.
                </p>
              )}

              {eventType === 'WEBINAR' && (
                <div className="grid grid-cols-1 gap-3 md:grid-cols-3 sm:gap-4">
                  <UserSearchMultiSelect
                    id="ev-webinar-hosts"
                    label="Webinar Host(s)"
                    placeholder="Search hosts..."
                    candidates={levelCandidates}
                    allKnownUsers={allKnownUsers}
                    selectedIds={webinarHostIds}
                    defaultNewUserRole="PARTICIPANT"
                    defaultState={competitionScope === 'STATE_LEVEL' ? stateScope : ''}
                    defaultCollege={competitionScope === 'INTERCOLLEGE' ? collegeScope : ''}
                    defaultDesignation="Webinar Host"
                    currentUser={currentUser}
                    onToggle={(id) => toggleId(setWebinarHostIds, id)}
                    onUserCreated={handleCreatedUser}
                  />
                  <UserSearchMultiSelect
                    id="ev-webinar-speakers"
                    label="Speaker(s)"
                    placeholder="Search speakers..."
                    candidates={levelCandidates}
                    allKnownUsers={allKnownUsers}
                    selectedIds={webinarSpeakerIds}
                    defaultNewUserRole="PARTICIPANT"
                    defaultState={competitionScope === 'STATE_LEVEL' ? stateScope : ''}
                    defaultCollege={competitionScope === 'INTERCOLLEGE' ? collegeScope : ''}
                    defaultDesignation="Speaker"
                    currentUser={currentUser}
                    onToggle={(id) => toggleId(setWebinarSpeakerIds, id)}
                    onUserCreated={handleCreatedUser}
                  />
                  <UserSearchMultiSelect
                    id="ev-webinar-coordinators"
                    label="Webinar Coordinator(s)"
                    placeholder="Search coordinators..."
                    candidates={levelCandidates}
                    allKnownUsers={allKnownUsers}
                    selectedIds={webinarCoordinatorIds}
                    defaultNewUserRole="PARTICIPANT"
                    defaultState={competitionScope === 'STATE_LEVEL' ? stateScope : ''}
                    defaultCollege={competitionScope === 'INTERCOLLEGE' ? collegeScope : ''}
                    defaultDesignation="Webinar Coordinator"
                    currentUser={currentUser}
                    onToggle={(id) => toggleId(setWebinarCoordinatorIds, id)}
                    onUserCreated={handleCreatedUser}
                  />
                </div>
              )}
            </section>
          )}

          {eventType === 'OFFLINE' && (
            <section className="rounded-sm border border-amber-600/30 bg-amber-50/70 dark:bg-amber-950/20 p-3 sm:p-4 space-y-3 sm:space-y-4">
              <h3 className="text-sm sm:text-base font-semibold text-[#111B20] dark:text-[#E8E8DE]">
                Offline Event Configuration
              </h3>

              <div className="grid grid-cols-1 gap-3 sm:gap-4 sm:grid-cols-3">
                <div>
                  <label htmlFor="ev-off-date" className={labelClass}>
                    Event Date
                  </label>
                  <input
                    id="ev-off-date"
                    type="date"
                    value={offlineDate}
                    onChange={(e) => setOfflineDate(e.target.value)}
                    className={inputClass}
                  />
                </div>
                <div>
                  <label htmlFor="ev-off-start" className={labelClass}>
                    Start Time
                  </label>
                  <input
                    id="ev-off-start"
                    type="time"
                    value={offlineStartTime}
                    onChange={(e) => setOfflineStartTime(e.target.value)}
                    className={inputClass}
                  />
                </div>
                <div>
                  <label htmlFor="ev-off-end" className={labelClass}>
                    End Time
                  </label>
                  <input
                    id="ev-off-end"
                    type="time"
                    value={offlineEndTime}
                    onChange={(e) => setOfflineEndTime(e.target.value)}
                    className={inputClass}
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 gap-3 sm:gap-4 sm:grid-cols-2">
                <div>
                  <label htmlFor="ev-venue-name" className={labelClass}>
                    Venue Name *
                  </label>
                  <input
                    id="ev-venue-name"
                    type="text"
                    required={eventType === 'OFFLINE'}
                    value={venueName}
                    onChange={(e) => setVenueName(e.target.value)}
                    placeholder="e.g., IMA House Auditorium"
                    className={inputClass}
                  />
                </div>
                <div>
                  <label htmlFor="ev-fee" className={labelClass}>
                    Participation Fee (optional)
                  </label>
                  <input
                    id="ev-fee"
                    type="text"
                    value={participationFee}
                    onChange={(e) => setParticipationFee(e.target.value)}
                    placeholder="e.g., Free or INR 250"
                    className={inputClass}
                  />
                </div>
                <div className="sm:col-span-2">
                  <label htmlFor="ev-venue-address" className={labelClass}>
                    Complete Venue Address
                  </label>
                  <textarea
                    id="ev-venue-address"
                    rows={2}
                    value={venueAddress}
                    onChange={(e) => setVenueAddress(e.target.value)}
                    placeholder="Street, campus, landmark, PIN code"
                    className={textareaClass}
                  />
                </div>
                <div>
                  <label htmlFor="ev-venue-city" className={labelClass}>
                    City *
                  </label>
                  <input
                    id="ev-venue-city"
                    type="text"
                    required={eventType === 'OFFLINE'}
                    value={venueCity}
                    onChange={(e) => setVenueCity(e.target.value)}
                    className={inputClass}
                  />
                </div>
                <div>
                  <label htmlFor="ev-venue-state" className={labelClass}>
                    State *
                  </label>
                  <input
                    id="ev-venue-state"
                    type="text"
                    required={eventType === 'OFFLINE'}
                    value={venueState}
                    onChange={(e) => setVenueState(e.target.value)}
                    className={inputClass}
                  />
                </div>
              </div>

              <UserSearchMultiSelect
                id="ev-offline-coordinators"
                label="Offline Event Coordinator(s)"
                placeholder="Search coordinators..."
                candidates={levelCandidates}
                allKnownUsers={allKnownUsers}
                selectedIds={offlineCoordinatorIds}
                defaultNewUserRole="PARTICIPANT"
                defaultState={competitionScope === 'STATE_LEVEL' ? stateScope : ''}
                defaultCollege={competitionScope === 'INTERCOLLEGE' ? collegeScope : ''}
                defaultDesignation="Event Coordinator"
                currentUser={currentUser}
                onToggle={(id) => toggleId(setOfflineCoordinatorIds, id)}
                onUserCreated={handleCreatedUser}
              />
            </section>
          )}

          {/* Dynamic Flyer Management */}
          <section className="rounded-sm border border-[#111B20]/15 dark:border-[#75838A]/30 bg-[#F4F5EF] dark:bg-[#111B20] p-3 sm:p-4 space-y-3 sm:space-y-4">
            <div className="flex items-start justify-between gap-3">
              <div>
                <h3 className="text-sm sm:text-base font-semibold text-[#111B20] dark:text-[#E8E8DE]">
                  Dynamic event flyer (External HTTPS or Google Drive link)
                </h3>
                <p className="mt-0.5 text-xs leading-relaxed text-[#5A6870] dark:text-[#93A0A6]">
                  Paste a publicly shared Google Drive URL or direct HTTPS image URL.
                </p>
              </div>
              {flyerUrl && (
                <button
                  type="button"
                  onClick={() => {
                    setFlyerUrl('');
                    setFlyerCrop(undefined);
                  }}
                  className="inline-flex min-h-[36px] items-center gap-1.5 rounded-sm border border-rose-500/35 bg-white dark:bg-[#172329] px-3 text-xs font-semibold text-rose-700 dark:text-rose-400 hover:bg-rose-50"
                >
                  <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                  Remove flyer
                </button>
              )}
            </div>

            <input
              id="ev-flyer"
              type="url"
              value={flyerUrl}
              onChange={(e) => {
                const nextUrl = e.target.value;
                if (nextUrl.trim() !== flyerUrl.trim()) {
                  setFlyerCrop(undefined);
                }
                setFlyerUrl(nextUrl);
              }}
              placeholder="https://drive.google.com/file/d/<FILE_ID>/view?usp=sharing or https://.../flyer.jpg"
              className="w-full min-h-[42px] rounded-sm border border-[#111B20]/20 dark:border-[#75838A]/35 bg-white dark:bg-[#172329] px-3 font-mono text-xs text-[#111B20] dark:text-[#E8E8DE]"
            />

            {flyerUrl.trim() && !parsedFlyer.isValid && (
              <p className="text-xs font-medium text-rose-700 dark:text-rose-400">
                {parsedFlyer.error}
              </p>
            )}

            {parsedFlyer.isValid && parsedFlyer.sourceType !== 'NONE' && (
              <div className="grid grid-cols-1 gap-3 sm:gap-4 md:grid-cols-2 items-start">
                <div className="space-y-2">
                  <div className="overflow-hidden rounded-sm border border-[#111B20]/15 dark:border-[#75838A]/30 bg-[#EAECE4] dark:bg-[#0C1317]">
                    <FlyerImage
                      flyer={previewFlyerMetadata}
                      title={title || 'Flyer Preview'}
                      category={category}
                      className="aspect-[16/9]"
                    />
                  </div>
                  <button
                    type="button"
                    onClick={() => setFlyerCropperOpen(true)}
                    className="inline-flex min-h-[34px] items-center gap-1.5 rounded-sm border border-[#0F766E]/45 bg-white px-3 text-xs font-semibold text-[#0F766E] hover:bg-[#0F766E] hover:text-white transition-colors dark:border-[#66D6CB]/45 dark:bg-[#172329] dark:text-[#66D6CB]"
                  >
                    <Crop className="h-3.5 w-3.5" aria-hidden="true" />
                    Adjust Frame / Crop (16:9)
                  </button>
                </div>
                <div className="space-y-2 text-xs text-[#3E4D54] dark:text-[#A6B1B6]">
                  <p>
                    <span className="font-semibold text-[#111B20] dark:text-[#E8E8DE]">
                      Source Type:
                    </span>{' '}
                    {parsedFlyer.sourceType === 'GOOGLE_DRIVE'
                      ? 'Google Drive Link'
                      : 'External HTTPS Image'}
                  </p>
                  {parsedFlyer.warnings.map((w, idx) => (
                    <div
                      key={idx}
                      className="flex items-start gap-2 rounded-sm border border-amber-500/40 bg-amber-50 dark:bg-amber-950/30 p-2.5 text-amber-900 dark:text-amber-200"
                    >
                      <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                      <span>{w}</span>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </section>

          {/* Eligibility, Registration Window & Capacity */}
          <section className="grid grid-cols-1 gap-3 sm:gap-4 sm:grid-cols-2">
            <div>
              <label htmlFor="ev-elig" className={labelClass}>
                Eligibility Criteria
              </label>
              <input
                id="ev-elig"
                type="text"
                value={eligibilityCriteria}
                onChange={(e) => setEligibilityCriteria(e.target.value)}
                className={inputClass}
              />
            </div>
            <div>
              <label htmlFor="ev-audience" className={labelClass}>
                Target Audience
              </label>
              <input
                id="ev-audience"
                type="text"
                value={targetAudience}
                onChange={(e) => setTargetAudience(e.target.value)}
                className={inputClass}
              />
            </div>
            <div>
              <label htmlFor="ev-college-rest" className={labelClass}>
                College Restrictions
              </label>
              <input
                id="ev-college-rest"
                type="text"
                value={collegeRestrictions}
                onChange={(e) => setCollegeRestrictions(e.target.value)}
                className={inputClass}
              />
            </div>
            <div>
              <label htmlFor="ev-year-rest" className={labelClass}>
                Batch / Year Restrictions
              </label>
              <input
                id="ev-year-rest"
                type="text"
                value={yearRestrictions}
                onChange={(e) => setYearRestrictions(e.target.value)}
                className={inputClass}
              />
            </div>
            <div>
              <label htmlFor="ev-reg-open" className={labelClass}>
                Registration Opens
              </label>
              <input
                id="ev-reg-open"
                type="datetime-local"
                value={registrationOpensAt}
                onChange={(e) => setRegistrationOpensAt(e.target.value)}
                className={inputClass}
              />
            </div>
            <div>
              <label htmlFor="ev-reg-close" className={labelClass}>
                Registration Closes
              </label>
              <input
                id="ev-reg-close"
                type="datetime-local"
                value={registrationClosesAt}
                onChange={(e) => setRegistrationClosesAt(e.target.value)}
                className={inputClass}
              />
            </div>
            <div>
              <label htmlFor="ev-capacity" className={labelClass}>
                Maximum Participant Capacity
              </label>
              <input
                id="ev-capacity"
                type="number"
                min={1}
                max={50000}
                value={participantCapacity}
                onChange={(e) => setParticipantCapacity(e.target.value)}
                className={`${inputClass} font-mono`}
              />
            </div>
            <div className="flex flex-col justify-end gap-2 pb-1">
              <label className="flex items-center gap-2.5 text-xs font-medium text-[#111B20] dark:text-[#E8E8DE] cursor-pointer">
                <input
                  type="checkbox"
                  checked={registrationOpen}
                  onChange={(e) => setRegistrationOpen(e.target.checked)}
                  className="h-4 w-4 accent-[#0F766E]"
                />
                Accepting participant registrations
              </label>
              <label className="flex items-center gap-2.5 text-xs font-medium text-[#111B20] dark:text-[#E8E8DE] cursor-pointer">
                <input
                  type="checkbox"
                  checked={waitlistEnabled}
                  onChange={(e) => setWaitlistEnabled(e.target.checked)}
                  className="h-4 w-4 accent-amber-600"
                />
                Enable automatic waitlist when capacity is full
              </label>
            </div>
          </section>

          {/* Contact, Instructions & Lifecycle */}
          <section className="grid grid-cols-1 gap-3 sm:gap-4 sm:grid-cols-3 border-t border-[#111B20]/12 dark:border-[#75838A]/25 pt-4">
            <div>
              <label htmlFor="ev-cname" className={labelClass}>
                Primary Contact Name
              </label>
              <input
                id="ev-cname"
                type="text"
                value={contactName}
                onChange={(e) => setContactName(e.target.value)}
                className={inputClass}
              />
            </div>
            <div>
              <label htmlFor="ev-cemail" className={labelClass}>
                Contact Email
              </label>
              <input
                id="ev-cemail"
                type="email"
                value={contactEmail}
                onChange={(e) => setContactEmail(e.target.value)}
                className={inputClass}
              />
            </div>
            <div>
              <label htmlFor="ev-cphone" className={labelClass}>
                Contact Phone
              </label>
              <input
                id="ev-cphone"
                type="tel"
                value={contactPhone}
                onChange={(e) => setContactPhone(e.target.value)}
                className={inputClass}
              />
            </div>

            <div className="sm:col-span-3">
              <label htmlFor="ev-inst" className={labelClass}>
                {eventType === 'QUIZ' ? 'Examination Instructions' : 'Event Instructions'}
              </label>
              <textarea
                id="ev-inst"
                rows={3}
                value={instructions}
                onChange={(e) => setInstructions(e.target.value)}
                className={textareaClass}
              />
            </div>

            <div className="sm:col-span-2">
              <label htmlFor="ev-terms" className={labelClass}>
                Terms &amp; Conditions
              </label>
              <textarea
                id="ev-terms"
                rows={2}
                value={termsAndConditions}
                onChange={(e) => setTermsAndConditions(e.target.value)}
                className={textareaClass}
              />
            </div>

            <div>
              <label htmlFor="ev-status" className={labelClass}>
                Event lifecycle status
              </label>
              <select
                id="ev-status"
                value={status}
                onChange={(e) => setStatus(e.target.value as QuizStatus)}
                className={inputClass}
              >
                <option value="DRAFT">Draft (Hidden from participants)</option>
                <option value="PREPARATION">Under Preparation</option>
                <option value="PUBLISHED">Published (Visible to participants)</option>
                <option value="READY">Ready</option>
                <option value="ARCHIVED">Archived</option>
              </select>
            </div>
          </section>

          <div className="flex flex-wrap items-center justify-end gap-2 sm:gap-3 border-t border-[#111B20]/12 dark:border-[#75838A]/25 pt-3 sm:pt-4">
            <button
              type="button"
              onClick={onClose}
              className="min-h-[38px] sm:min-h-[42px] rounded-sm border border-[#111B20]/20 dark:border-[#75838A]/40 bg-[#F4F5EF] dark:bg-[#111B20] px-3 sm:px-4 text-xs sm:text-sm font-semibold text-[#111B20] dark:text-[#E8E8DE]"
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={saving}
              onClick={(e) => handleSubmit(e, 'DRAFT')}
              className="min-h-[38px] sm:min-h-[42px] rounded-sm border border-[#111B20]/20 dark:border-[#75838A]/40 bg-[#F4F5EF] dark:bg-[#111B20] px-3 sm:px-4 text-xs sm:text-sm font-semibold text-[#3E4D54] dark:text-[#A6B1B6] disabled:opacity-60"
            >
              Save as draft
            </button>
            <button
              type="submit"
              disabled={saving}
              className="min-h-[38px] sm:min-h-[42px] rounded-sm bg-[#B9D96B] px-4 sm:px-5 text-xs sm:text-sm font-semibold text-[#111B20] hover:bg-[#66D6CB] disabled:opacity-60 transition-colors"
            >
              {saving ? 'Saving...' : initialQuiz ? 'Save changes' : 'Create Event'}
            </button>
          </div>
        </form>
      </div>

      {flyerCropperOpen && parsedFlyer.isValid && parsedFlyer.displayUrl && (
        <PhotoFrameCropper
          imageUrl={parsedFlyer.displayUrl}
          fallbackImageUrl={parsedFlyer.fallbackUrl}
          aspectRatio={16 / 9}
          aspectLabel="16:9"
          title="Adjust Event Flyer Frame"
          subtitle="Drag and zoom to frame your flyer in the exact 16:9 card ratio used across the site."
          previewTitle={title || 'Official Event'}
          previewSubtitle={category || 'Official Event'}
          initialCrop={flyerCrop}
          onApply={(nextCrop) => setFlyerCrop(nextCrop)}
          onClose={() => setFlyerCropperOpen(false)}
        />
      )}
    </div>
  );
}
