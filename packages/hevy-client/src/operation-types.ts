import type * as api from "./generated/client/api/index.js";

type OperationOptions<T extends (...args: never[]) => unknown> = NonNullable<
	Parameters<T>[0]
>;
type OperationQuery<T extends (...args: never[]) => unknown> = NonNullable<
	OperationOptions<T> extends { query?: infer Q } ? Q : never
>;
type OperationPath<T extends (...args: never[]) => unknown> = NonNullable<
	OperationOptions<T> extends { path?: infer P } ? P : never
>;
type OperationBody<T extends (...args: never[]) => unknown> = NonNullable<
	OperationOptions<T> extends { body?: infer B } ? B : never
>;
type OperationResponse<
	T extends (...args: never[]) => Promise<{ data: unknown }>,
> = Exclude<Awaited<ReturnType<T>>["data"], undefined>;

export type GetV1BodyMeasurementsQuery = OperationQuery<
	typeof api.getV1BodyMeasurements
>;
export type GetV1BodyMeasurementsStatus200 = OperationResponse<
	typeof api.getV1BodyMeasurements
>;
export type GetV1BodyMeasurementsResponse = GetV1BodyMeasurementsStatus200;

export type GetV1BodyMeasurementsDatePath = OperationPath<
	typeof api.getV1BodyMeasurementsDate
>;
export type GetV1BodyMeasurementsDateStatus200 = OperationResponse<
	typeof api.getV1BodyMeasurementsDate
>;
export type GetV1BodyMeasurementsDateResponse =
	GetV1BodyMeasurementsDateStatus200;

export type GetV1ExerciseHistoryExercisetemplateidQuery = OperationQuery<
	typeof api.getV1ExerciseHistoryExercisetemplateid
>;
export type GetV1ExerciseHistoryExercisetemplateidStatus200 = OperationResponse<
	typeof api.getV1ExerciseHistoryExercisetemplateid
>;

export type GetV1ExerciseTemplatesQuery = OperationQuery<
	typeof api.getV1ExerciseTemplates
>;
export type GetV1ExerciseTemplatesStatus200 = OperationResponse<
	typeof api.getV1ExerciseTemplates
>;

export type GetV1ExerciseTemplatesExercisetemplateidStatus200 =
	OperationResponse<typeof api.getV1ExerciseTemplatesExercisetemplateid>;

export type GetV1RoutineFoldersQuery = OperationQuery<
	typeof api.getV1RoutineFolders
>;
export type GetV1RoutineFoldersStatus200 = OperationResponse<
	typeof api.getV1RoutineFolders
>;

export type GetV1RoutineFoldersFolderidStatus200 = OperationResponse<
	typeof api.getV1RoutineFoldersFolderid
>;

export type GetV1RoutinesQuery = OperationQuery<typeof api.getV1Routines>;
export type GetV1RoutinesStatus200 = OperationResponse<
	typeof api.getV1Routines
>;

export type GetV1RoutinesRoutineidStatus200 = OperationResponse<
	typeof api.getV1RoutinesRoutineid
>;

export type GetV1UserInfoStatus200 = OperationResponse<
	typeof api.getV1UserInfo
>;

export type GetV1WorkoutsEventsQuery = OperationQuery<
	typeof api.getV1WorkoutsEvents
>;
export type GetV1WorkoutsEventsStatus200 = OperationResponse<
	typeof api.getV1WorkoutsEvents
>;

export type GetV1WorkoutsQuery = OperationQuery<typeof api.getV1Workouts>;
export type GetV1WorkoutsStatus200 = OperationResponse<
	typeof api.getV1Workouts
>;

export type GetV1WorkoutsCountStatus200 = OperationResponse<
	typeof api.getV1WorkoutsCount
>;

export type GetV1WorkoutsWorkoutidStatus200 = OperationResponse<
	typeof api.getV1WorkoutsWorkoutid
>;

export type PostV1BodyMeasurementsBody = OperationBody<
	typeof api.postV1BodyMeasurements
>;
export type PostV1BodyMeasurementsStatus201 = OperationResponse<
	typeof api.postV1BodyMeasurements
>;

export type PostV1ExerciseTemplatesStatus200 = OperationResponse<
	typeof api.postV1ExerciseTemplates
>;

export type PostV1RoutineFoldersStatus201 = OperationResponse<
	typeof api.postV1RoutineFolders
>;

export type PostV1RoutinesStatus201 = OperationResponse<
	typeof api.postV1Routines
>;

export type PostV1WorkoutsStatus201 = OperationResponse<
	typeof api.postV1Workouts
>;

export type PutV1BodyMeasurementsDateStatus200 = OperationResponse<
	typeof api.putV1BodyMeasurementsDate
>;

export type PutV1RoutinesRoutineidStatus200 = OperationResponse<
	typeof api.putV1RoutinesRoutineid
>;

export type PutV1WorkoutsWorkoutidStatus200 = OperationResponse<
	typeof api.putV1WorkoutsWorkoutid
>;
