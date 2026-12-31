import {cameraIssues} from '../shared/camera-health.js';
import {autoReturns} from '../shared/light-overrides.js';
import {correctionHistoryLimit} from '../shared/occupancy.js';

const parameters = {
  HomeId: {
    name: 'home_id',
    in: 'path',
    required: true,
    schema: {type: 'string', format: 'uuid'},
  },
  HouseholdId: {
    name: 'household_id',
    in: 'path',
    required: true,
    schema: {type: 'string', format: 'uuid'},
  },
  InvitationId: {
    name: 'invitation_id',
    in: 'path',
    required: true,
    schema: {type: 'string', format: 'uuid'},
  },
  UserId: {
    name: 'user_id',
    in: 'path',
    required: true,
    schema: {type: 'string', format: 'uuid'},
  },
  EdgeId: {
    name: 'edge_id',
    in: 'path',
    required: true,
    schema: {type: 'string', format: 'uuid'},
  },
  CameraId: {
    name: 'camera_id',
    in: 'path',
    required: true,
    schema: {type: 'string', format: 'uuid'},
  },
  LightId: {
    name: 'light_id',
    in: 'path',
    required: true,
    schema: {type: 'string', format: 'uuid'},
  },
  SectionId: {
    name: 'section_id',
    in: 'path',
    required: true,
    schema: {type: 'string'},
  },
  IdempotencyKey: {
    name: 'Idempotency-Key',
    in: 'header',
    required: true,
    schema: {type: 'string', minLength: 8, maxLength: 200},
  },
} as const;

function parameterRefs(...names: (keyof typeof parameters)[]) {
  return names.map((name) => ({$ref: `#/components/parameters/${name}`}));
}

function lightCommand(modes: string[], accepted: string, hold = false) {
  const required = [...(modes.length ? ['mode'] : []), ...(hold ? ['expected_config_revision', 'return_to_auto'] : [])];
  return {
    parameters: parameterRefs('HomeId', 'LightId', 'IdempotencyKey'),
    requestBody: {required: true, content: {'application/json': {schema: {
      type: 'object',
      ...(required.length ? {required} : {}),
      properties: {
        ...(modes.length ? {mode: {type: 'string', enum: modes}} : {}),
        ...(hold && {return_to_auto: {type:'string', enum:autoReturns.filter(choice => choice !== 'manual')}}),
        expected_config_revision: {type: 'integer', description: 'Revision reviewed before confirming the command.'},
        expected_override_mode: {type: 'string', enum: ['auto', 'forced_on', 'forced_off', 'external_override'],
          description: 'Override shown before confirming the change.'},
        expected_override_id: {type: ['string', 'null'], description: 'Reviewed override identity, or null if absent.'},
      },
    }}}},
    responses: {
      200: {description: accepted},
      400: {description: 'Invalid requested or reviewed mode.'},
      409: {description: 'Configuration or override changed since review. Refresh and confirm again.'},
      428: {description: 'Supplied configuration revision is invalid.'},
    },
  };
}

const householdRole = {type: 'string', enum: ['viewer', 'manager', 'owner']} as const;
const invitationFields = {
  invitation_id: {type: 'string'}, email: {type: 'string'}, role: householdRole,
  expires_at: {type: 'string', format: 'date-time'},
} as const;
const accessReview = {required: true, content: {'application/json': {schema: {
  type: 'object', required: ['review'], properties: {review: {type: 'string'}},
}}}} as const;

const replacementId = {type: 'string', format: 'uuid'} as const;
const replacementRequest = {required: true, content: {'application/json': {schema: {
  type: 'object', required: ['replacement_id'], properties: {replacement_id: replacementId},
}}}} as const;

const reviewedWorld = {type: 'integer', minimum: 0, description: 'World revision shown during review'} as const;
const reviewedEdge = {type: 'string', minLength: 1, description: 'Paired controller at the time of review'} as const;
const classificationOperation = {
  summary: 'Classify a light as indoor or outdoor_property',
  description: 'Managers and Owners may classify a light. Only an Owner can enable inferred occupancy.',
  parameters: parameterRefs('HomeId', 'LightId', 'IdempotencyKey'),
  requestBody: {required: true, content: {'application/json': {schema: {
    type: 'object', required: ['classification', 'expected_config_revision'],
    properties: {
      classification: {type: 'string', enum: ['indoor', 'outdoor_property']},
      inferred_occupancy_eligible: {type: 'boolean', default: false},
      expected_config_revision: {type: 'integer', minimum: 0},
    },
  }}}},
  responses: {
    200: {description: 'Light classification changed'},
    400: {description: 'Invalid classification or inferred occupancy setting'},
    403: {description: 'Insufficient household role'},
    404: {description: 'Light or property unavailable'},
    409: {description: 'Configuration changed since review'},
    428: {description: 'Expected configuration revision required'},
  },
} as const;

const occupancyReview = {
  expected_edge_id: reviewedEdge,
  expected_world_revision: reviewedWorld,
  expected_count: {type: 'integer', minimum: 0, description: 'Reported count shown during review'},
} as const;

const occupancyQueuedResponse = {
  description: 'Reconciliation queued; reported occupancy changes only after edge telemetry',
  content: {'application/json': {schema: {
    type: 'object', required: ['home_id', 'section_id', 'request_id', 'correction_id', 'requested_count', 'status'],
    properties: {
      home_id: {type: 'string'}, section_id: {type: 'string'}, request_id: {type: 'string'},
      correction_id: {type: 'string', description: 'Match this ID in runtime occupancy_corrections, including after a retry.'},
      requested_count: {type: 'integer', minimum: 0, maximum: 10000}, status: {const: 'queued'},
    },
  }}},
} as const;

const lifecycleProperties = {
  lifecycle: {enum: ['draft', 'shadow', 'active', 'degraded'], description: 'Requested mode'},
  lifecycle_status: {enum: ['unconfirmed', 'queued', 'applied', 'rejected']},
  applied_lifecycle: {enum: ['draft', 'shadow', 'active', 'degraded', null],
    description: 'Last mode confirmed by this controller, including while disconnected.'},
  applied_config_revision: {type: ['integer', 'null'], minimum: 0},
  lifecycle_error: {type: ['string', 'null']},
} as const;

export const OPENAPI_DOCUMENT = {
  openapi: '3.1.0',
  info: {
    title: 'LumenSight Control Plane API',
    version: '2.0.0',
    description:
      'Home-scoped control, synchronization, and runtime state. JSON fields use snake_case; live clients should negotiate the lumen.v2.protobuf WebSocket subprotocol.',
  },
  servers: [{url: '/'}],
  security: [{bearerAuth: []}],
  paths: {
    '/healthz': {get: {security: [], responses: {200: {description: 'Healthy'}}}},
    '/readyz': {
      get: {
        security: [],
        responses: {
          200: {description: 'Dependencies ready'},
          503: {description: 'Dependency unavailable'},
        },
      },
    },
    '/api/v2/auth/register': {
      post: {
        security: [],
        summary: 'Create an Owner account and TOTP enrollment',
        responses: {201: {description: 'Enrollment created'}},
      },
    },
    '/api/v2/auth/login': {
      post: {
        security: [],
        summary: 'Sign in with password and TOTP or recovery code',
        responses: {200: {description: 'Rotating session tokens'}},
      },
    },
    '/api/v2/auth/totp/restart': {
      post: {
        security: [],
        summary: 'Replace setup details for an unfinished Owner enrollment after checking the original password',
        requestBody: {required: true, content: {'application/json': {schema: {
          type: 'object', required: ['email', 'password'],
          properties: {email: {type: 'string'}, password: {type: 'string', writeOnly: true}},
        }}}},
        responses: {
          200: {description: 'New setup key and single-use recovery codes. The previous details have expired.',
            content: {'application/json': {schema: {
              type: 'object', required: ['totp_secret', 'otpauth_uri', 'recovery_codes'],
              properties: {totp_secret: {type: 'string'}, otpauth_uri: {type: 'string'},
                recovery_codes: {type: 'array', items: {type: 'string'}}},
            }}}},
          401: {description: 'Credentials refused, setup changed or enrollment already completed'},
        },
      },
    },
    '/api/v2/auth/totp/replacement': {
      post: {
        summary: 'Show one new setup key and eight recovery codes for ten minutes. Supersedes this session’s earlier setup.',
        responses: {
          200: {description: 'Keep the current authenticator until confirmation succeeds.',
            content: {'application/json': {schema: {
              type: 'object', required: ['replacement_id', 'totp_secret', 'recovery_codes', 'expires_at'],
              properties: {replacement_id: replacementId, totp_secret: {type: 'string'},
                recovery_codes: {type: 'array', minItems: 8, maxItems: 8, uniqueItems: true, items: {type: 'string'}},
                expires_at: {type: 'string', format: 'date-time'}},
            }}}},
          401: {description: 'Sign in to replace a verified authenticator'},
        },
      },
      delete: {
        summary: 'Cancel a pending replacement in this session',
        requestBody: replacementRequest,
        responses: {
          200: {description: 'Setup discarded. Current authenticator and recovery codes remain active.',
            content: {'application/json': {schema: {type: 'object', required: ['cancelled'],
              properties: {cancelled: {const: true}}}}}},
          409: {description: 'Setup expired, changed or already completed'},
        },
      },
    },
    '/api/v2/auth/totp/replace': {
      post: {
        summary: 'Replace the authenticator and all recovery codes and end other coordinator sessions',
        requestBody: {required: true, content: {'application/json': {schema: {
          type: 'object', required: ['replacement_id', 'password', 'code', 'new_code'],
          properties: {replacement_id: replacementId, password: {type: 'string', writeOnly: true},
            code: {type: 'string', writeOnly: true, description: 'Current authenticator or unused current recovery code'},
            new_code: {type: 'string', writeOnly: true, description: 'Code from the new authenticator'}},
        }}}},
        responses: {
          200: {description: 'Replaced. This session and independent local controller grants remain active.',
            content: {'application/json': {schema: {type: 'object', required: ['replaced'],
              properties: {replaced: {const: true}}}}}},
          403: {description: 'Password, current proof or code from the new authenticator was refused'},
          409: {description: 'Setup expired, changed or already completed'},
        },
      },
    },
    '/api/v2/auth/totp/replacement/status': {
      post: {
        summary: 'Check a lost reply for this session without resending credentials or making another change',
        requestBody: replacementRequest,
        responses: {200: {description: 'Only replaced confirms success. A pending request may still finish.',
          content: {'application/json': {schema: {type: 'object', required: ['status'],
            properties: {status: {enum: ['replaced', 'pending', 'unavailable']}}}}}}},
      },
    },
    '/api/v2/auth/totp/verify': {
      post: {
        security: [],
        summary: 'Verify mandatory Owner TOTP enrollment',
        requestBody: {required: true, content: {'application/json': {schema: {
          type: 'object', required: ['email', 'password', 'code'],
          properties: {email: {type: 'string'}, password: {type: 'string', writeOnly: true},
            code: {type: 'string', writeOnly: true}, client: {type: 'string'},
            issue_session: {type: 'boolean', default: true, description: 'Set false for setup without sign-in.'}},
        }}}},
        responses: {200: {description: 'Rotating session tokens, or verified=true when issue_session is false'}},
      },
    },
    '/api/v2/auth/totp': {
      post: {
        security: [],
        summary: 'Complete a mobile TOTP or recovery-code challenge',
        responses: {200: {description: 'Rotating session tokens'}},
      },
    },
    '/api/v2/auth/refresh': {
      post: {
        security: [],
        summary: 'Rotate a hashed refresh token',
        responses: {
          200: {description: 'Replacement access and refresh tokens'},
          401: {description: 'Refresh token is invalid, expired, or revoked'},
        },
      },
    },
    '/api/v2/auth/logout': {
      post: {
        summary: 'Revoke the current session or cancel a provisional desktop delivery',
        requestBody: {content: {'application/json': {schema: {
          type: 'object', properties: {
            cancel_delivery: {type: 'boolean', default: false,
              description: 'Also accept the provisional access token to cancel only its own delivery.'},
          },
        }}}},
        responses: {
          200: {description: 'Session revoked. delivery_cancelled is true if the approval remains unused.'},
          401: {description: 'Invalid or inactive access token'},
        },
      },
    },
    '/api/v2/auth/account': {
      get: {
        summary: 'Review personal details, active sessions and household deletion impact',
        responses: {200: {description: 'Account, memberships, sessions and review digest'}},
      },
    },
    '/api/v2/auth/export': {
      get: {
        summary: 'Export the signed-in account’s retained activity, newest first',
        parameters: [{in: 'query', name: 'before', schema: {type: 'string'}}],
        responses: {200: {description: 'At most 500 entries and a nullable before cursor'},
          409: {description: 'Start over after journal eviction'}},
      },
    },
    '/api/v2/auth/sessions/revoke': {
      post: {
        summary: 'Sign out another session of this account',
        requestBody: {required: true, content: {'application/json': {schema: {
          type: 'object', required: ['session_id'], properties: {session_id: {type: 'string'}},
        }}}},
        responses: {200: {description: 'Session revoked'}, 404: {description: 'Session not found'},
          409: {description: 'Use logout for the current session'}},
      },
    },
    '/api/v2/auth/account/delete': {
      post: {
        summary: 'Delete this account after reviewing household impact and renewing both factors',
        requestBody: {required: true, content: {'application/json': {schema: {
          type: 'object', required: ['review', 'email', 'password', 'code'],
          properties: {review: {type: 'string'}, email: {type: 'string'},
            password: {type: 'string', writeOnly: true}, code: {type: 'string', writeOnly: true}},
        }}}},
        responses: {200: {description: 'Account deleted and all sessions revoked'},
          403: {description: 'Reauthentication failed'}, 409: {description: 'Review changed or Owner required'}},
      },
    },
    '/api/v2/auth/whoami': {
      get: {
        summary: 'Read the current account and household roles',
        responses: {200: {description: 'Current account'}},
      },
    },
    '/api/v2/households/{household_id}/access': {
      get: {
        summary: 'Review members and pending invitations in one household (Owner)',
        description: 'The review binds this session to the household, roles, membership generations and pending offers. Codes are never returned.',
        parameters: parameterRefs('HouseholdId'),
        responses: {
          200: {description: 'Current household access', content: {'application/json': {schema: {
            type: 'object', required: ['household_id', 'name', 'members', 'invitations', 'review'],
            properties: {
              household_id: {type: 'string'}, name: {type: 'string'}, review: {type: 'string'},
              members: {type: 'array', items: {type: 'object', required: ['user_id', 'email', 'role'],
                properties: {user_id: {type: 'string'}, email: {type: 'string'}, role: householdRole}}},
              invitations: {type: 'array', items: {type: 'object',
                required: ['invitation_id', 'email', 'role', 'expires_at'], properties: invitationFields}},
            },
          }}}},
          403: {description: 'Owner access required'},
        },
      },
    },
    '/api/v2/households/{household_id}/invitations/{invitation_id}/withdraw': {
      post: {
        summary: 'Withdraw one reviewed pending invitation (Owner)',
        parameters: parameterRefs('HouseholdId', 'InvitationId', 'IdempotencyKey'),
        requestBody: accessReview,
        responses: {
          200: {description: 'Invitation withdrawn', content: {'application/json': {schema: {
            type: 'object', required: ['household_id', 'invitation_id', 'withdrawn'],
            properties: {household_id: {type: 'string'}, invitation_id: {type: 'string'}, withdrawn: {const: true}},
          }}}},
          403: {description: 'Owner access required'}, 409: {description: 'Refresh and review current access'},
        },
      },
    },
    '/api/v2/households/{household_id}/members/{user_id}/remove': {
      post: {
        summary: 'Remove a reviewed Viewer or Manager from this household (Owner)',
        description: 'Also withdraws every pending invitation for this person in the household. Local phone grants and other households are independent.',
        parameters: parameterRefs('HouseholdId', 'UserId', 'IdempotencyKey'),
        requestBody: accessReview,
        responses: {
          200: {description: 'Membership ended', content: {'application/json': {schema: {
            type: 'object', required: ['household_id', 'user_id', 'removed'],
            properties: {household_id: {type: 'string'}, user_id: {type: 'string'}, removed: {const: true}},
          }}}},
          403: {description: 'Owner access required'}, 409: {description: 'Access changed or target is an Owner'},
        },
      },
    },
    '/api/v2/households/{household_id}/invitations': {
      post: {
        summary: 'Create a single-use expiring invitation (Owner)',
        parameters: parameterRefs('HouseholdId', 'IdempotencyKey'),
        requestBody: {required: true, content: {'application/json': {schema: {
          type: 'object', required: ['email', 'role'], properties: {email: {type: 'string'}, role: householdRole},
        }}}},
        responses: {
          201: {description: 'Share privately before the original deadline', content: {'application/json': {schema: {
            type: 'object', required: ['household_id', 'invitation_id', 'invitation_code', 'email', 'role', 'expires_at'],
            properties: {...invitationFields, household_id: {type: 'string'}, invitation_code: {type: 'string'}},
          }}}},
          403: {description: 'Owner access required'},
          410: {description: 'This invitation was used, withdrawn, removed or expired. Review before issuing another.'},
        },
      },
    },
    '/api/v2/invitations/accept': {
      post: {
        summary: 'Consume an invitation matching the signed-in account email',
        description: 'New members take the offered role. Existing roles remain unchanged unless accepting an Owner invitation with accept_ownership=true.',
        parameters: parameterRefs('IdempotencyKey'),
        requestBody: {required: true, content: {'application/json': {schema: {
          type: 'object', required: ['invitation_code'],
          properties: {invitation_code: {type: 'string', writeOnly: true}, accept_ownership: {type: 'boolean'}},
        }}}},
        responses: {
          200: {description: 'Effective household role after acceptance', content: {'application/json': {schema: {
            type: 'object', required: ['household_id', 'role'], properties: {household_id: {type: 'string'}, role: householdRole},
          }}}},
          401: {description: 'Invalid or expired invitation or sign-in'},
          410: {description: 'The previously confirmed membership no longer applies'},
        },
      },
    },
    '/api/v2/auth/device/start': {
      post: {
        security: [],
        summary: 'Begin desktop or CLI device authorization',
        responses: {201: {description: 'Device and user codes'}},
      },
    },
    '/api/v2/auth/device/authorize': {
      post: {
        security: [],
        summary: 'Approve the displayed device with both factors without issuing a browser session',
        requestBody: {required: true, content: {'application/json': {schema: {
          type: 'object', required: ['email', 'password', 'totp_code', 'user_code'],
          properties: {email: {type: 'string'}, password: {type: 'string', writeOnly: true},
            totp_code: {type: 'string', writeOnly: true, description: 'Authenticator or recovery code'},
            user_code: {type: 'string', writeOnly: true}},
        }}}},
        responses: {200: {description: 'Device authorization approved'}, 401: {description: 'Invalid proof'},
          404: {description: 'Device code invalid, consumed or expired'}, 409: {description: 'Approved by a different account'}},
      },
    },
    '/api/v2/auth/device/approve': {
      post: {
        summary: 'Approve a displayed device code',
        responses: {200: {description: 'Device authorization approved'}},
      },
    },
    '/api/v2/auth/device/token': {
      post: {
        security: [],
        summary: 'Poll a device authorization for CLI or desktop sign-in',
        requestBody: {required: true, content: {'application/json': {schema: {
          type: 'object', required: ['device_code'], properties: {
            device_code: {type: 'string', writeOnly: true}, client: {type: 'string', enum: ['desktop', 'cli'], default: 'cli'},
            confirm_delivery: {type: 'boolean', default: false, description: 'Stage inactive desktop credentials until receipt.'},
          },
        }}}},
        responses: {
          200: {description: 'Session tokens. With confirmation_required true, confirm delivery before using them.'},
          400: {description: 'Expired, consumed or incompatible authorization'},
          428: {description: 'Authorization is still pending'},
        },
      },
    },
    '/api/v2/auth/device/confirm': {
      post: {
        security: [],
        summary: 'Activate the latest desktop delivery or acknowledge the same unrotated session',
        requestBody: {required: true, content: {'application/json': {schema: {
          type: 'object', required: ['device_code', 'refresh_token'], properties: {
            device_code: {type: 'string', writeOnly: true}, refresh_token: {type: 'string', writeOnly: true},
          },
        }}}},
        responses: {
          200: {description: 'Receipt confirmed', content: {'application/json': {schema: {
            type: 'object', required: ['confirmed'], properties: {confirmed: {type: 'boolean', const: true}},
          }}}},
          400: {description: 'Unknown, expired, replaced or revoked delivery'},
        },
      },
    },
    '/api/v2/homes': {
      get: {
        summary: 'List role-filtered homes',
        responses: {
          200: {
            description: 'Home catalog',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    homes: {
                      type: 'array',
                      items: {$ref: '#/components/schemas/HomeSummary'},
                    },
                  },
                },
              },
            },
          },
        },
      },
      post: {
        summary: 'Create an empty draft home',
        description:
          'initial_lights must be absent or empty. Pair an edge, connect Home Assistant locally, and add each selected candidate through its signed edge attestation.',
        parameters: parameterRefs('IdempotencyKey'),
        responses: {201: {description: 'Draft runtime snapshot'}},
      },
    },
    '/api/v2/homes/{home_id}': {
      get: {
        summary: 'Read one role-filtered home summary',
        parameters: parameterRefs('HomeId'),
        responses: {200: {description: 'Home summary'}},
      },
    },
    '/api/v2/homes/{home_id}/readiness': {
      get: {
        summary: 'Check whether an Owner can request activation (Manager or Owner)',
        description: 'Read-only preview for this home and revision. Activation requires both requested and applied Shadow. The controller validates local bindings, geometry and observations again before actuation.',
        parameters: parameterRefs('HomeId'),
        responses: {
          200: {description: 'Coordinator readiness and blocker codes', content: {'application/json': {schema: {
            type: 'object',
            required: ['home_id', 'world_revision', 'config_revision', 'active_lease', 'can_activate', 'blockers'],
            properties: {
              home_id: {type: 'string', format: 'uuid'},
              world_revision: {type: 'integer', minimum: 0},
              config_revision: {type: 'integer', minimum: 0},
              active_lease: {type: 'boolean'},
              can_activate: {type: 'boolean'},
              blockers: {type: 'array', items: {type: 'string'}},
              affected: {
                type: 'array', maxItems: 72,
                description: 'Up to three examples per blocker. Camera and light IDs refer to catalog rows. Model IDs refer to authored records.',
                items: {type: 'object', required: ['code', 'kind', 'id'], properties: {
                  code: {type: 'string'},
                  kind: {type: 'string', enum: ['camera', 'light', 'section', 'model_camera', 'model_fixture']},
                  id: {type: 'string', minLength: 1, maxLength: 256},
                }},
              },
            },
          }}}},
          403: {description: 'Manager or Owner role required'},
        },
      },
    },
    '/api/v2/homes/{home_id}/runtime': {
      get: {
        summary: 'Read a complete live runtime snapshot',
        parameters: parameterRefs('HomeId'),
        responses: {
          200: {
            description: 'Runtime snapshot',
            content: {
              'application/json': {
                schema: {$ref: '#/components/schemas/RuntimeSnapshot'},
              },
            },
          },
        },
      },
    },
    '/api/v2/homes/{home_id}/edge/pair': {
      post: {
        summary: 'Create a one-time edge pairing code (Owner)',
        parameters: parameterRefs('HomeId', 'IdempotencyKey'),
        responses: {201: {description: 'Pairing code created with its own expiry'},
          410: {description: 'This code expired or was already used. Review before requesting a new code.'}},
      },
    },
    '/api/v2/homes/{home_id}/edge/release': {
      post: {
        summary: 'Release and revoke the active edge after local lease fencing (Owner)',
        description:
          'Requires expected_config_revision and a short-lived Ed25519 release attestation produced only after the edge has persisted active_lease=false.',
        parameters: parameterRefs('HomeId', 'IdempotencyKey'),
        responses: {
          200: {description: 'Edge revoked. Shadow is requested with no controller proof. Rebind and recalibrate cameras, renew consent and verify selected fixtures before activation.'},
          409: {description: 'No edge is paired or revision conflict'},
        },
      },
    },
    '/api/v2/homes/{home_id}/edge': {
      get: {
        summary: 'Read active edge health and lease state',
        parameters: parameterRefs('HomeId'),
        responses: {200: {description: 'Edge status'}},
      },
    },
    '/api/v2/homes/{home_id}/lifecycle': {
      post: {
        summary: 'Request draft, shadow, or active mode (Owner)',
        description:
          'Only applied_lifecycle confirms the controller mode. A disconnected controller retains its last applied mode. Activation requires a current lease, shadow review, calibrated cameras, an eye-height fit for light zones, confirmed portal coverage where needed and reciprocal assignments to available managed fixtures. Rejection requests a safety sync in Shadow. A local emergency pause supersedes earlier requests and requires a new Owner activation against the updated revision.',
        parameters: parameterRefs('HomeId', 'IdempotencyKey'),
        requestBody: {required: true, content: {'application/json': {schema: {
          type: 'object', required: ['lifecycle', 'expected_config_revision'],
          properties: {
            lifecycle: {enum: ['draft', 'shadow', 'active']},
            expected_config_revision: {type: 'integer', minimum: 0},
            expected_world_revision: {...reviewedWorld, description: 'Reviewed world revision for activation'},
          },
        }}}},
        responses: {
          200: {description: 'Request recorded. Check lifecycle_status for controller acknowledgement.',
            content: {'application/json': {schema: {$ref: '#/components/schemas/HomeSummary'}}}},
          409: {description: 'Configuration or reviewed world changed, or activation readiness checks failed'},
        },
      },
    },
    '/api/v2/edges/claim': {
      post: {
        security: [],
        summary: 'Claim a paired home with Ed25519 proof of possession',
        description:
          'signature is unpadded base64url Ed25519 over UTF-8 lumensight-edge-claim-v2\\0{PAIRING_CODE_UPPER}\\0{version}\\0{architecture}, using the submitted SPKI PEM public key. With expected_home_id, append \\0{expected_home_id} to the signed bytes. A different property is rejected before the pairing code can be consumed.',
        parameters: parameterRefs('IdempotencyKey'),
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                additionalProperties: false,
                required: [
                  'pairing_code',
                  'version',
                  'architecture',
                  'public_key',
                  'signature',
                ],
                properties: {
                  pairing_code: {type: 'string'},
                  expected_home_id: {type: 'string', minLength: 1},
                  version: {type: 'string'},
                  architecture: {type: 'string'},
                  public_key: {
                    type: 'string',
                    description: 'Ed25519 SubjectPublicKeyInfo PEM',
                  },
                  signature: {
                    type: 'string',
                    contentEncoding: 'base64url',
                  },
                },
              },
            },
          },
        },
        responses: {
          201: {description: 'Opaque edge credential and leased home scope'},
          401: {description: 'Pairing code or proof of possession is invalid'},
        },
      },
    },
    '/api/v2/edges/{edge_id}/heartbeat': {
      post: {
        security: [{edgeAuth: []}],
        summary: 'Renew the active edge lease',
        description:
          'The assigned edge sends a fresh heartbeat every 20 seconds. The last 16 receipts are retained per writer. A duplicate returns the original deadline. Renewal is allowed after expiry. Other edge-scoped data APIs require an unexpired 60-second lease.',
        parameters: parameterRefs('EdgeId', 'IdempotencyKey'),
        responses: {200: {description: 'Lease renewed'}},
      },
    },
    '/api/v2/edges/{edge_id}/discoveries': {
      post: {
        security: [{edgeAuth: []}],
        summary: 'Publish sanitized ONVIF discovery candidates',
        parameters: parameterRefs('EdgeId', 'IdempotencyKey'),
        responses: {200: {description: 'Discovery candidates accepted'}},
      },
    },
    '/api/v2/edges/{edge_id}/runtime': {
      post: {
        security: [{edgeAuth: []}],
        summary: 'Publish home-scoped camera, occupancy, and actual-light telemetry',
        parameters: parameterRefs('EdgeId', 'IdempotencyKey'),
        responses: {200: {description: 'Runtime snapshot reconciled'}},
      },
    },
    '/api/v2/homes/{home_id}/cameras': {
      get: {
        summary: 'List camera health',
        parameters: parameterRefs('HomeId'),
        responses: {200: {description: 'Camera list'}},
      },
      post: {
        summary: 'Register sanitized metadata for an authored camera',
        description:
          'Pause automation before changing camera bindings. Bind the private ONVIF or RTSP source separately on the local edge. Do not send a source URL or credentials.',
        parameters: parameterRefs('HomeId', 'IdempotencyKey'),
        responses: {201: {description: 'Camera binding created'}},
      },
    },
    '/api/v2/homes/{home_id}/cameras/discover': {
      get: {
        summary: 'Read the latest sanitized edge discovery result',
        description:
          'Returns opaque device fingerprints and public labels only. Camera endpoints, credentials, scopes, and source URLs are never returned by the cloud.',
        parameters: parameterRefs('HomeId'),
        responses: {200: {description: 'Discovery status and sanitized cameras'}},
      },
      post: {
        summary: 'Queue home-scoped ONVIF discovery on the active edge',
        description:
          'Requires Manager access, Idempotency-Key, and expected_config_revision. The 202 response confirms only that discovery was requested or queued and never returns cached cameras as a new result.',
        parameters: parameterRefs('HomeId', 'IdempotencyKey'),
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                additionalProperties: false,
                required: ['expected_config_revision'],
                properties: {
                  expected_config_revision: {
                    type: 'integer',
                    minimum: 0,
                  },
                },
              },
            },
          },
        },
        responses: {
          202: {description: 'Discovery command requested or queued'},
          409: {description: 'No paired edge or revision conflict'},
        },
      },
    },
    '/api/v2/homes/{home_id}/cameras/{camera_id}/calibrate': {
      post: {
        summary: 'Queue a surveyed camera calibration while automation is paused',
        description: 'Supply 4 to 256 correspondences with image_x, image_y, world_x, world_z and optional world_y. Include at least four floor markers and at least three elevated markers for an eye-height fit. Supply floor_y, a nonzero forward_world vector and expected_config_revision. image_space defaults to rtmo_640. For source, provide image_width and image_height in 1..16384. sight_policy defaults to reachable and also accepts in_view. The previous fit is retained until the edge accepts the replacement. A rejected solve is identified by calibration_status and calibration_error. Correct it using the latest configuration revision and a fresh idempotency key.',
        parameters: parameterRefs('HomeId', 'CameraId', 'IdempotencyKey'),
        responses: {
          202: {description: 'Calibration queued on the active edge'},
          409: {description: 'No paired edge or revision conflict'},
        },
      },
    },
    '/api/v2/homes/{home_id}/cameras/{camera_id}/cloud-inference': {
      post: {
        summary: 'Set per-camera encrypted cloud-inference consent (Owner)',
        parameters: parameterRefs('HomeId', 'CameraId', 'IdempotencyKey'),
        responses: {200: {description: 'Consent state changed'}},
      },
    },
    '/api/v2/homes/{home_id}/cameras/{camera_id}': {
      delete: {
        summary: 'Remove a camera binding and its edge-owned secret',
        parameters: parameterRefs('HomeId', 'CameraId', 'IdempotencyKey'),
        responses: {200: {description: 'Camera removed'}},
      },
    },
    '/api/v2/homes/{home_id}/lights': {
      get: {
        summary: 'List every light with actual and desired state',
        parameters: parameterRefs('HomeId'),
        responses: {200: {description: 'Light list'}},
      },
      post: {
        summary: 'Explicitly add one edge-attested Home Assistant light',
        description:
          'Requires expected_config_revision and candidate_attestation. Set candidate_attestation to the unexpired signed selection_attestation returned by the local edge picker. The light starts unassigned and unmanaged at its reported Home Assistant state.',
        parameters: parameterRefs('HomeId', 'IdempotencyKey'),
        requestBody: {required: true, content: {'application/json': {schema: {
          type: 'object', required: ['entity_id', 'display_name', 'expected_config_revision', 'candidate_attestation'],
          properties: {
            entity_id: {type: 'string', example: 'light.entry'},
            display_name: {type: 'string', minLength: 1, maxLength: 120},
            expected_config_revision: {type: 'integer'},
            expected_edge_id: reviewedEdge,
            candidate_attestation: {type: 'object', required: ['payload', 'signature'],
              properties: {payload: {type: 'string'}, signature: {type: 'string'}}},
          },
        }}}},
        responses: {
          201: {description: 'Unmanaged light added'},
          409: {description: 'The controller or configuration changed, or this light was already added.'},
        },
      },
    },
    '/api/v2/homes/{home_id}/lights/{light_id}/assign': {
      post: {
        summary: 'Assign zones and optionally begin managing a selected light',
        description:
          'Every zone must be a confirmed authored LightZone in the active schema-v3 world, and both the fixture and zone records must reference each other. Arbitrary nonempty zone IDs are rejected.',
        parameters: parameterRefs('HomeId', 'LightId', 'IdempotencyKey'),
        responses: {
          200: {description: 'Light assignment changed'},
          409: {description: 'Assignment does not match authored topology'},
        },
      },
    },
    '/api/v2/homes/{home_id}/lights/{light_id}/retire': {
      post: {
        summary: 'Retire an unused selection from the property (Owner)',
        description: 'Requires confirmed Shadow, a current writer and no pending commands, override, management, zone or layout reference. Leaves Home Assistant unchanged.',
        parameters: parameterRefs('HomeId', 'LightId', 'IdempotencyKey'),
        requestBody: {required: true, content: {'application/json': {schema: {
          type: 'object', required: ['expected_config_revision', 'expected_world_revision', 'expected_edge_id', 'expected_entity_id'],
          properties: {
            expected_config_revision: {type: 'integer', minimum: 0}, expected_world_revision: reviewedWorld,
            expected_edge_id: reviewedEdge, expected_entity_id: {type: 'string', minLength: 1},
          },
        }}}},
        responses: {
          200: {description: 'Selection removed and controller sync queued. Returns home_id, light_id, entity_id, retired and config_revision.'},
          403: {description: 'Owner access required'}, 404: {description: 'Selection not found'},
          409: {description: 'Selection is still in use or the review is out of date'},
          428: {description: 'Complete review required'},
        },
      },
    },
    '/api/v2/homes/{home_id}/lights/{light_id}/classify': {
      post: classificationOperation,
    },
    '/api/v2/homes/{home_id}/lights/{light_id}/classification': {
      patch: classificationOperation,
    },
    '/api/v2/homes/{home_id}/lights/{light_id}/hold': {
      post: {
        summary: 'Force a light temporarily, starting at acceptance',
        description: 'The controller releases the hold at its absolute deadline or after fresh confirmed empty readings in all assigned rooms.',
        ...lightCommand(['forced_on', 'forced_off'], 'Hold accepted with override_id and override_until', true),
      },
    },
    '/api/v2/homes/{home_id}/lights/{light_id}/wall-switch': {
      post: {
        summary: 'Choose when future external overrides return to Auto',
        description: 'Defaults to manual. Saving changes the configuration and leaves an existing override untouched.',
        parameters: parameterRefs('HomeId', 'LightId', 'IdempotencyKey'),
        requestBody: {required:true, content:{'application/json':{schema:{
          type:'object', required:['return_to_auto', 'expected_config_revision'], properties:{
            return_to_auto:{type:'string', enum:autoReturns},
            expected_config_revision:{type:'integer', minimum:0},
          },
        }}}},
        responses: {200:{description:'Setting accepted'}, 400:{description:'Invalid return setting'},
          409:{description:'Configuration changed'}, 428:{description:'Expected configuration revision required'}},
      },
    },
    '/api/v2/homes/{home_id}/lights/resume-all': {
      post: {
        summary: 'Return the reviewed set of overrides in one property to Auto',
        parameters: parameterRefs('HomeId', 'IdempotencyKey'),
        requestBody: {required:true, content:{'application/json':{schema:{
          type:'object', required:['expected_overrides','expected_config_revision'], properties:{
            expected_config_revision:{type:'integer', minimum:0}, expected_edge_id:reviewedEdge,
            expected_overrides:{type:'array', minItems:1, uniqueItems:true, items:{
              type:'object', required:['id','mode'], properties:{
                id:{type:'string'}, mode:{type:'string',enum:['forced_on','forced_off','external_override']},
                override_id:{type:'string',description:'Include the identity when present in the fixture reading.'},
              },
            }},
          },
        }}}},
        responses: {200:{description:'Property ID and number of overrides accepted for release'},
          409:{description:'Controller, configuration or override set changed. Review again.'},
          428:{description:'Expected configuration revision required'}},
      },
    },
    '/api/v2/homes/{home_id}/lights/{light_id}/set': {
      post: {
        summary: 'Persist a forced_on or forced_off manual override',
        ...lightCommand(['forced_on', 'forced_off'], 'Manual override accepted'),
      },
    },
    '/api/v2/homes/{home_id}/lights/{light_id}/resume-auto': {
      post: {
        summary: 'Clear a manual or external override and resume Auto',
        ...lightCommand([], 'Automatic control resumed'),
      },
    },
    '/api/v2/homes/{home_id}/lights/{light_id}/mode': {
      patch: {
        summary: 'Change a fixture override or resume Auto',
        ...lightCommand(['auto', 'forced_on', 'forced_off'], 'Fixture mode accepted'),
      },
    },
    '/api/v2/homes/{home_id}/occupancy': {
      get: {
        summary: 'List section occupancy counts and uncertainty',
        parameters: parameterRefs('HomeId'),
        responses: {200: {description: 'Section occupancy list'}},
      },
    },
    '/api/v2/homes/{home_id}/occupancy/{section_id}/reconcile': {
      post: {
        summary: 'Queue an operator-confirmed section count for the property edge',
        parameters: parameterRefs('HomeId', 'SectionId', 'IdempotencyKey'),
        requestBody: {required: true, content: {'application/json': {schema: {
          type: 'object', required: ['count'], properties: {
            count: {type: 'integer', minimum: 0, maximum: 10000}, ...occupancyReview,
          },
        }}}},
        responses: {202: occupancyQueuedResponse, 409: {description: 'Review changed or controller not paired'},
          422: {description: 'This section does not support occupancy correction'}},
      },
    },
    '/api/v2/homes/{home_id}/occupancy/{section_id}/clear': {
      post: {
        summary: 'Queue clearing occupancy tokens in one section',
        parameters: parameterRefs('HomeId', 'SectionId', 'IdempotencyKey'),
        requestBody: {content: {'application/json': {schema: {type: 'object', properties: occupancyReview}}}},
        responses: {202: occupancyQueuedResponse, 409: {description: 'Review changed or controller not paired'},
          422: {description: 'This section does not support occupancy correction'}},
      },
    },
    '/api/v2/homes/{home_id}/world': {
      put: {
        deprecated: true,
        summary: 'Reject a direct cloud-authored world mutation',
        description:
          'The control plane is not a world writer. Authored transactions use the protected local-edge endpoint; the active edge then commits through the edge-scoped endpoint below.',
        parameters: parameterRefs('HomeId', 'IdempotencyKey'),
        responses: {
          409: {description: 'active_edge_required'},
        },
      },
      get: {
        summary: 'Download the current content-addressed world snapshot',
        description:
          'Accepts a household access token, or the active edge credential for exactly this leased home using Bearer authentication plus X-Lumen-Edge-Id. ETag is the quoted SHA-256 snapshot digest.',
        parameters: parameterRefs('HomeId'),
        responses: {
          200: {
            description: 'The .lumenworld snapshot bytes',
            headers: {
              ETag: {
                description: 'Quoted SHA-256 digest of the response bytes',
                schema: {type: 'string'},
              },
            },
            content: {
              'application/octet-stream': {
                schema: {type: 'string', contentEncoding: 'binary'},
              },
            },
          },
          403: {description: 'Edge is paired to a different home'},
          404: {description: 'No current world snapshot'},
        },
      },
    },
    '/api/v2/edges/{edge_id}/homes/{home_id}/world': {
      put: {
        security: [{edgeAuth: []}],
        summary: 'Commit an authored or reconstructed world snapshot from the active edge',
        description:
          'Checks writer, expected_world_revision and active commissioning before storage and publication. The latest commit retains its request identity per writer across global receipt eviction. Retry with the original key and exact body.',
        parameters: parameterRefs('EdgeId', 'HomeId', 'IdempotencyKey'),
        responses: {
          200: {description: 'Reconstructed world committed'},
          409: {description: 'World or configuration conflict, commissioning incomplete, or lease expired'},
        },
      },
    },
    '/api/v2/internal/inference/authorize': {
      post: {
        security: [{inferenceWorkerAuth: []}],
        summary: 'Authorize one edge and camera for memory-only cloud inference',
        description:
          'The worker authenticates with LUMEN_INFERENCE_WORKER_SECRET. X-Lumen-Edge-Credential is checked by hash and is never returned. allowed=true requires the active leased edge and explicit per-camera Owner consent.',
        parameters: [
          {
            name: 'X-Lumen-Edge-Credential',
            in: 'header',
            required: true,
            schema: {type: 'string'},
          },
        ],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                additionalProperties: false,
                required: ['homeId', 'cameraId', 'edgeId'],
                properties: {
                  homeId: {type: 'string', format: 'uuid'},
                  cameraId: {type: 'string', format: 'uuid'},
                  edgeId: {type: 'string', format: 'uuid'},
                },
              },
            },
          },
        },
        responses: {
          200: {
            description: 'Authorization decision',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['allowed'],
                  properties: {
                    allowed: {type: 'boolean'},
                    home_id: {type: 'string', format: 'uuid'},
                    camera_id: {type: 'string', format: 'uuid'},
                  },
                },
              },
            },
          },
          401: {description: 'Invalid inference worker credential'},
          503: {description: 'Inference authorization is disabled'},
        },
      },
    },
    '/api/v2/homes/{home_id}/events': {
      get: {
        summary: 'Authenticated home-scoped resumable binary WebSocket stream',
        description:
          'Negotiate lumen.v2.protobuf. LiveEnvelope carries ready, complete snapshots, runtime events, and resync_required. Use lease_expires_at_unix_ms as the freshness deadline. Fresh heartbeats emit edge.changed and extend the deadline. Expiry can produce an offline snapshot at an unchanged sequence. The server schedules reconnect after 12 minutes. Over 64 queued updates or 16 MiB of buffered output closes the socket with 1013. Resume from the last applied sequence.',
        parameters: parameterRefs('HomeId'),
        responses: {101: {description: 'WebSocket upgrade'}},
      },
    },
    '/api/v2/events': {
      get: {
        summary: 'Authenticated edge synchronization and compatibility WebSocket',
        description:
          'Edges negotiate lumen.v2.protobuf.edge. Inbound messages are limited to 64 KiB. Split oversized snapshots into ordered 48 KiB EdgeSnapshotChunk messages, up to 8 MiB total and 30 seconds. The server verifies the complete envelope digest before committing and acknowledging. Controller receipts must include home_id, idempotency_key, config_revision and the minimal action result. A repair can consume one rejected calibration revision with config.reconcile. Overload closes with 1013. Replay unacknowledged records after reconnecting.',
        responses: {101: {description: 'WebSocket upgrade'}},
      },
    },
  },
  components: {
    securitySchemes: {
      bearerAuth: {type: 'http', scheme: 'bearer', bearerFormat: 'Lumen access token'},
      edgeAuth: {
        type: 'http',
        scheme: 'bearer',
        bearerFormat: 'Opaque active-edge credential',
      },
      inferenceWorkerAuth: {
        type: 'http',
        scheme: 'bearer',
        bearerFormat: 'LUMEN_INFERENCE_WORKER_SECRET',
      },
    },
    parameters,
    schemas: {
      HomeSummary: {
        type: 'object',
        required: [
          'id',
          'household_id',
          'name',
          'role',
          'lifecycle',
          'world_revision',
          'config_revision',
          'event_sequence',
        ],
        properties: {
          id: {type: 'string', format: 'uuid'},
          household_id: {type: 'string', format: 'uuid'},
          name: {type: 'string'},
          role: {enum: ['owner', 'manager', 'viewer']},
          ...lifecycleProperties,
          world_revision: {type: 'integer', minimum: 0},
          config_revision: {type: 'integer', minimum: 0},
          event_sequence: {type: 'integer', minimum: 0},
        },
      },
      RuntimeSnapshot: {
        type: 'object',
        required: ['home', 'edge', 'cameras', 'occupancy', 'zones', 'lights'],
        properties: {
          home: {$ref: '#/components/schemas/HomeSummary'},
          ...lifecycleProperties,
          edge: {type: 'object', properties: {
            pairing_expires_at: {type: 'string', format: 'date-time',
              description: 'Last usable offer. At this deadline display unpaired unless a newer snapshot supersedes it.'},
            lease_expires_at: {type: ['string', 'null'], format: 'date-time',
              description: 'Expire the online indication locally at this deadline even on an idle stream.'},
          }},
          cameras: {type: 'array', items: {type: 'object', properties: {
            last_health_at: {type: ['string', 'null'], format: 'date-time'},
            health_issue: {enum: [...cameraIssues, null],
              description: 'Last reported problem, if known. Independent of the current inference backend.'},
            last_frame_at: {type: ['string', 'null'], format: 'date-time',
              description: 'Most recent accepted image, independent of health and calibration updates.'},
            calibrated: {type: 'boolean'},
            eye_calibrated: {type: ['boolean', 'null']},
            calibration_status: {enum: ['queued', 'applied', 'rejected']},
            calibration_error: {type: ['string', 'null']},
            cloud_inference_enabled: {type: 'boolean', description: 'Owner consent'},
            cloud_inference_active: {type: ['boolean', 'null'],
              description: 'Observed activity. Unknown when absent, stale, or disconnected.'},
          }}},
          occupancy: {type: 'array', items: {type: 'object'}},
          occupancy_corrections: {type: 'array', maxItems: correctionHistoryLimit,
            description: 'Oldest first. A controller receipt is independent of the observed section count.',
            items: {type: 'object', required: ['correction_id', 'section_id', 'requested_count', 'world_revision', 'status'],
              properties: {
                correction_id: {type: 'string'}, section_id: {type: 'string'},
                requested_count: {type: 'integer', minimum: 0, maximum: 10000}, world_revision: reviewedWorld,
                status: {enum: ['queued', 'applied', 'rejected', 'unconfirmed']},
              }}},
          zones: {type: 'array', items: {type: 'object'}},
          lights: {type: 'array', items: {type: 'object'}},
        },
      },
    },
  },
} as const;
