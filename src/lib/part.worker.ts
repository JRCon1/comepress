/**
 * One of the workers that read and encode parts of a large file at once, for the conversion
 * worker that hands them out.
 */
import { serveTasks } from "./pool";

serveTasks(self as unknown as Parameters<typeof serveTasks>[0]);
