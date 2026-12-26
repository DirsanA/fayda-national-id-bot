import { getDb } from "@/lib/mongodb";
import { Collection, ObjectId } from "mongodb";

export interface AnnouncementDocument {
  _id?: ObjectId;
  title: string;
  message: string;
  status: "draft" | "published";
  publishedAt?: Date;
  sentCount?: number;
  totalTarget?: number;
  createdAt: Date;
  updatedAt: Date;
}

let announcementSortIndexPromise: Promise<void> | null = null;

export async function getAnnouncementsCollection(): Promise<Collection<AnnouncementDocument>> {
  const db = await getDb();
  const col = db.collection<AnnouncementDocument>("announcements");
  if (!announcementSortIndexPromise) {
    announcementSortIndexPromise = col.createIndex({ createdAt: -1 }).then(() => undefined).catch((err) => {
      announcementSortIndexPromise = null;
      console.warn("[MongoDB] Announcement createdAt index could not be ensured; continuing without it:", err);
    });
  }
  await announcementSortIndexPromise;
  return col;
}
