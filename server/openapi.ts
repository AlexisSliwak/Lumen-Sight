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
    '/api/v2/auth/totp/verify': {
      post: {
        security: [],
        summary: 'Verify mandatory Owner TOTP enrollment and issue a session',
        responses: {200: {description: 'Rotating session tokens'}},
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
        summary: 'Revoke the current refresh session',
        responses: {200: {description: 'Session revoked'}},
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
    '/api/v2/households/{household_id}/invitations': {
      post: {
        summary: 'Create a single-use expiring invitation (Owner)',
        parameters: [
          {$ref: '#/components/parameters/HouseholdId'},
          {$ref: '#/components/parameters/IdempotencyKey'},
        ],
        responses: {201: {description: 'Invitation code created'}},
      },
    },
    '/api/v2/invitations/accept': {
      post: {
        summary: 'Accept an invitation or explicitly take on an Owner role',
        requestBody: {required: true, content: {'application/json': {schema: {
          type: 'object', required: ['invitation_code'],
          properties: {invitation_code: {type: 'string'}, accept_ownership: {type: 'boolean'}},
        }}}},
        parameters: [{$ref: '#/components/parameters/IdempotencyKey'}],
        responses: {200: {description: 'Household membership created'}},
      },
    },
    '/api/v2/auth/device/start': {
      post: {
        security: [],
        summary: 'Begin desktop device authorization',
        responses: {201: {description: 'Device and user codes'}},
      },
    },
    '/api/v2/auth/device/approve': {
      post: {
        summary: 'Approve a displayed desktop device code',
        responses: {200: {description: 'Device authorization approved'}},
      },
    },
    '/api/v2/auth/device/token': {
      post: {
        security: [],
        summary: 'Poll and consume a desktop device authorization',
        responses: {
          200: {description: 'Rotating session tokens'},
          428: {description: 'Authorization is still pending'},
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
        parameters: [{$ref: '#/components/parameters/IdempotencyKey'}],
        responses: {201: {description: 'Draft runtime snapshot'}},
      },
    },
    '/api/v2/homes/{home_id}': {
      get: {
        summary: 'Read one role-filtered home summary',
        parameters: [{$ref: '#/components/parameters/HomeId'}],
        responses: {200: {description: 'Home summary'}},
      },
    },
    '/api/v2/homes/{home_id}/runtime': {
      get: {
        summary: 'Read a complete live runtime snapshot',
        parameters: [{$ref: '#/components/parameters/HomeId'}],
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
        parameters: [
          {$ref: '#/components/parameters/HomeId'},
          {$ref: '#/components/parameters/IdempotencyKey'},
        ],
        responses: {201: {description: 'Pairing code created'}},
      },
    },
    '/api/v2/homes/{home_id}/edge/release': {
      post: {
        summary: 'Release and revoke the active edge after local lease fencing (Owner)',
        description:
          'Requires expected_config_revision and a short-lived Ed25519 release attestation produced only after the edge has persisted active_lease=false.',
        parameters: [
          {$ref: '#/components/parameters/HomeId'},
          {$ref: '#/components/parameters/IdempotencyKey'},
        ],
        responses: {
          200: {description: 'Edge credential revoked and home unpaired'},
          409: {description: 'No edge is paired or revision conflict'},
        },
      },
    },
    '/api/v2/homes/{home_id}/edge': {
      get: {
        summary: 'Read active edge health and lease state',
        parameters: [{$ref: '#/components/parameters/HomeId'}],
        responses: {200: {description: 'Edge status'}},
      },
    },
    '/api/v2/homes/{home_id}/lifecycle': {
      post: {
        summary: 'Move a home between draft, shadow, and active (Owner)',
        description:
          'Activation readiness is derived from the checksummed active schema-v3 world and current runtime catalog; request-supplied readiness flags are ignored. It requires an unexpired edge lease, prior shadow review, calibrated authored cameras, confirmed camera-observed portals, and bidirectionally mapped managed fixtures. An edge rejection automatically rolls the home back to shadow.',
        parameters: [
          {$ref: '#/components/parameters/HomeId'},
          {$ref: '#/components/parameters/IdempotencyKey'},
        ],
        responses: {
          200: {description: 'Lifecycle changed'},
          409: {description: 'Activation readiness checks failed'},
        },
      },
    },
    '/api/v2/edges/claim': {
      post: {
        security: [],
        summary: 'Claim a paired home with Ed25519 proof of possession',
        description:
          'signature is unpadded base64url Ed25519 over UTF-8 lumensight-edge-claim-v2\\0{PAIRING_CODE_UPPER}\\0{version}\\0{architecture}, using the submitted SPKI PEM public key.',
        parameters: [{$ref: '#/components/parameters/IdempotencyKey'}],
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
          'The assigned edge sends this authenticated heartbeat every 20 seconds. Heartbeat renewal is allowed after an idle expiry; all other edge-scoped data APIs require a currently unexpired 60-second lease.',
        parameters: [
          {$ref: '#/components/parameters/EdgeId'},
          {$ref: '#/components/parameters/IdempotencyKey'},
        ],
        responses: {200: {description: 'Lease renewed'}},
      },
    },
    '/api/v2/edges/{edge_id}/discoveries': {
      post: {
        security: [{edgeAuth: []}],
        summary: 'Publish sanitized ONVIF discovery candidates',
        parameters: [
          {$ref: '#/components/parameters/EdgeId'},
          {$ref: '#/components/parameters/IdempotencyKey'},
        ],
        responses: {200: {description: 'Discovery candidates accepted'}},
      },
    },
    '/api/v2/edges/{edge_id}/runtime': {
      post: {
        security: [{edgeAuth: []}],
        summary: 'Publish home-scoped camera, occupancy, and actual-light telemetry',
        parameters: [
          {$ref: '#/components/parameters/EdgeId'},
          {$ref: '#/components/parameters/IdempotencyKey'},
        ],
        responses: {200: {description: 'Runtime snapshot reconciled'}},
      },
    },
    '/api/v2/homes/{home_id}/cameras': {
      get: {
        summary: 'List camera health',
        parameters: [{$ref: '#/components/parameters/HomeId'}],
        responses: {200: {description: 'Camera list'}},
      },
      post: {
        summary: 'Register sanitized metadata for an authored camera',
        description:
          'No source URL or credential is accepted. The private ONVIF/RTSP source is bound separately through the local edge API; the resulting home.sync catalog command preserves that boundary.',
        parameters: [
          {$ref: '#/components/parameters/HomeId'},
          {$ref: '#/components/parameters/IdempotencyKey'},
        ],
        responses: {201: {description: 'Camera binding created'}},
      },
    },
    '/api/v2/homes/{home_id}/cameras/discover': {
      get: {
        summary: 'Read the latest sanitized edge discovery result',
        description:
          'Returns opaque device fingerprints and public labels only. Camera endpoints, credentials, scopes, and source URLs are never returned by the cloud.',
        parameters: [{$ref: '#/components/parameters/HomeId'}],
        responses: {200: {description: 'Discovery status and sanitized cameras'}},
      },
      post: {
        summary: 'Queue home-scoped ONVIF discovery on the active edge',
        description:
          'Requires Manager access, Idempotency-Key, and expected_config_revision. The 202 response confirms only that discovery was requested or queued and never returns cached cameras as a new result.',
        parameters: [
          {$ref: '#/components/parameters/HomeId'},
          {$ref: '#/components/parameters/IdempotencyKey'},
        ],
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
        summary: 'Queue fiducial intrinsics/extrinsics calibration',
        parameters: [
          {$ref: '#/components/parameters/HomeId'},
          {$ref: '#/components/parameters/CameraId'},
          {$ref: '#/components/parameters/IdempotencyKey'},
        ],
        responses: {
          202: {description: 'Calibration queued on the active edge'},
          409: {description: 'No paired edge or revision conflict'},
        },
      },
    },
    '/api/v2/homes/{home_id}/cameras/{camera_id}/cloud-inference': {
      post: {
        summary: 'Set per-camera encrypted cloud-inference consent (Owner)',
        parameters: [
          {$ref: '#/components/parameters/HomeId'},
          {$ref: '#/components/parameters/CameraId'},
          {$ref: '#/components/parameters/IdempotencyKey'},
        ],
        responses: {200: {description: 'Consent state changed'}},
      },
    },
    '/api/v2/homes/{home_id}/cameras/{camera_id}': {
      delete: {
        summary: 'Remove a camera binding and its edge-owned secret',
        parameters: [
          {$ref: '#/components/parameters/HomeId'},
          {$ref: '#/components/parameters/CameraId'},
          {$ref: '#/components/parameters/IdempotencyKey'},
        ],
        responses: {200: {description: 'Camera removed'}},
      },
    },
    '/api/v2/homes/{home_id}/lights': {
      get: {
        summary: 'List every light with actual and desired state',
        parameters: [{$ref: '#/components/parameters/HomeId'}],
        responses: {200: {description: 'Light list'}},
      },
      post: {
        summary: 'Explicitly add one edge-attested Home Assistant light',
        description:
          'Requires expected_config_revision plus the unexpired signed selection_attestation returned by the local edge picker. The light starts unassigned and unmanaged at its reported Home Assistant state.',
        parameters: [
          {$ref: '#/components/parameters/HomeId'},
          {$ref: '#/components/parameters/IdempotencyKey'},
        ],
        responses: {201: {description: 'Unmanaged light added'}},
      },
    },
    '/api/v2/homes/{home_id}/lights/{light_id}/assign': {
      post: {
        summary: 'Assign zones and optionally begin managing a selected light',
        description:
          'Every zone must be a confirmed authored LightZone in the active schema-v3 world, and both the fixture and zone records must reference each other. Arbitrary nonempty zone IDs are rejected.',
        parameters: [
          {$ref: '#/components/parameters/HomeId'},
          {$ref: '#/components/parameters/LightId'},
          {$ref: '#/components/parameters/IdempotencyKey'},
        ],
        responses: {
          200: {description: 'Light assignment changed'},
          409: {description: 'Assignment does not match authored topology'},
        },
      },
    },
    '/api/v2/homes/{home_id}/lights/{light_id}/classify': {
      post: {
        summary: 'Classify a light as indoor or outdoor_property',
        description:
          'Only an Owner can enable inferred occupancy for an outdoor fixture.',
        parameters: [
          {$ref: '#/components/parameters/HomeId'},
          {$ref: '#/components/parameters/LightId'},
          {$ref: '#/components/parameters/IdempotencyKey'},
        ],
        responses: {200: {description: 'Light classification changed'}},
      },
    },
    '/api/v2/homes/{home_id}/lights/{light_id}/set': {
      post: {
        summary: 'Persist a forced_on or forced_off manual override',
        parameters: [
          {$ref: '#/components/parameters/HomeId'},
          {$ref: '#/components/parameters/LightId'},
          {$ref: '#/components/parameters/IdempotencyKey'},
        ],
        responses: {200: {description: 'Manual override accepted'}},
      },
    },
    '/api/v2/homes/{home_id}/lights/{light_id}/resume-auto': {
      post: {
        summary: 'Clear a manual or external override and resume Auto',
        parameters: [
          {$ref: '#/components/parameters/HomeId'},
          {$ref: '#/components/parameters/LightId'},
          {$ref: '#/components/parameters/IdempotencyKey'},
        ],
        responses: {200: {description: 'Automatic control resumed'}},
      },
    },
    '/api/v2/homes/{home_id}/occupancy': {
      get: {
        summary: 'List section occupancy counts and uncertainty',
        parameters: [{$ref: '#/components/parameters/HomeId'}],
        responses: {200: {description: 'Section occupancy list'}},
      },
    },
    '/api/v2/homes/{home_id}/occupancy/{section_id}/reconcile': {
      post: {
        summary: 'Replace an uncertain section count with an operator-confirmed count',
        parameters: [
          {$ref: '#/components/parameters/HomeId'},
          {$ref: '#/components/parameters/SectionId'},
          {$ref: '#/components/parameters/IdempotencyKey'},
        ],
        responses: {200: {description: 'Occupancy reconciled'}},
      },
    },
    '/api/v2/homes/{home_id}/occupancy/{section_id}/clear': {
      post: {
        summary: 'Clear every occupancy token in one section',
        parameters: [
          {$ref: '#/components/parameters/HomeId'},
          {$ref: '#/components/parameters/SectionId'},
          {$ref: '#/components/parameters/IdempotencyKey'},
        ],
        responses: {200: {description: 'Occupancy cleared'}},
      },
    },
    '/api/v2/homes/{home_id}/world': {
      put: {
        deprecated: true,
        summary: 'Reject a direct cloud-authored world mutation',
        description:
          'The control plane is not a world writer. Authored transactions use the protected local-edge endpoint; the active edge then commits through the edge-scoped endpoint below.',
        parameters: [
          {$ref: '#/components/parameters/HomeId'},
          {$ref: '#/components/parameters/IdempotencyKey'},
        ],
        responses: {
          409: {description: 'active_edge_required'},
        },
      },
      get: {
        summary: 'Download the current content-addressed world snapshot',
        description:
          'Accepts a household access token, or the active edge credential for exactly this leased home using Bearer authentication plus X-Lumen-Edge-Id. ETag is the quoted SHA-256 snapshot digest.',
        parameters: [{$ref: '#/components/parameters/HomeId'}],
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
          'Uses expected_world_revision and rejects a stale edge writer before the content-addressed object is committed. The edge validates and activates authored bundles locally before calling this endpoint.',
        parameters: [
          {$ref: '#/components/parameters/EdgeId'},
          {$ref: '#/components/parameters/HomeId'},
          {$ref: '#/components/parameters/IdempotencyKey'},
        ],
        responses: {
          200: {description: 'Reconstructed world committed'},
          409: {description: 'World revision conflict'},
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
          'Negotiate lumen.v2.protobuf. LiveEnvelope carries ready, complete snapshots, runtime events, and resync_required. The server schedules reconnect after 12 minutes.',
        parameters: [{$ref: '#/components/parameters/HomeId'}],
        responses: {101: {description: 'WebSocket upgrade'}},
      },
    },
    '/api/v2/events': {
      get: {
        summary: 'Authenticated edge synchronization and compatibility WebSocket',
        description:
          'Edges negotiate lumen.v2.protobuf and authenticate with their active lease credential. The legacy JSON mobile handshake remains a compatibility path; new clients use the home-scoped stream.',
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
    parameters: {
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
    },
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
          lifecycle: {enum: ['draft', 'shadow', 'active', 'degraded']},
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
          edge: {type: 'object'},
          cameras: {type: 'array', items: {type: 'object'}},
          occupancy: {type: 'array', items: {type: 'object'}},
          zones: {type: 'array', items: {type: 'object'}},
          lights: {type: 'array', items: {type: 'object'}},
        },
      },
    },
  },
} as const;
