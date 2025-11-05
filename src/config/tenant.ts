export type TenantConfig = {
  name: string;
  location: string;
  contact?: {
    email?: string;
    phone?: string;
    website?: string;
  };
  tagline?: string;
  features: {
    evidenceCapture: boolean;
    takedownWorkflow: boolean;
  };
};

export const tenant: TenantConfig = {
  name: "PeakPerformance IT",
  location: "Grande Prairie, Alberta, Canada",
  contact: {
    website: "https://peakperformance.example",
  },
  tagline: "Practical cyber defense and validation workflows for Geoff's team.",
  features: {
    evidenceCapture: true,
    takedownWorkflow: false,
  },
};
