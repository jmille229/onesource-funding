import { Toaster } from "@/components/ui/toaster";
import { Toaster as Sonner } from "@/components/ui/sonner";
import { TooltipProvider } from "@/components/ui/tooltip";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useEffect } from "react";
import { BrowserRouter, Routes, Route } from "react-router-dom";
import Index from "./pages/Index";
import HowItWorks from "./pages/HowItWorks";
import InvoiceFunding from "./pages/InvoiceFunding";
import WhyOneSource from "./pages/WhyOneSource";
import FAQ from "./pages/FAQ";
import Blog from "./pages/Blog";
import Article from "./pages/Article";
import NotFound from "./pages/NotFound";
import ScrollToTop from "./components/ScrollToTop";
import { APP_URL } from "./lib/links";

const queryClient = new QueryClient();

/** A retired page whose content moved to another One Source site: go there, leaving no history entry. */
const GoTo = ({ url }: { url: string }) => {
  useEffect(() => { window.location.replace(url); }, [url]);
  return null;
};

const App = () => (
  <QueryClientProvider client={queryClient}>
    <TooltipProvider>
      <Toaster />
      <Sonner />
      <BrowserRouter>
        <ScrollToTop />
        <Routes>
          <Route path="/" element={<Index />} />
          <Route path="/how-it-works" element={<HowItWorks />} />
          {/* The software has its own front door now (One Source Ledger). */}
          <Route path="/software" element={<GoTo url={APP_URL} />} />
          <Route path="/invoice-funding" element={<InvoiceFunding />} />
          <Route path="/why-one-source" element={<WhyOneSource />} />
          <Route path="/faq" element={<FAQ />} />
          <Route path="/blog" element={<Blog />} />
          <Route path="/blog/:slug" element={<Article />} />
          {/* ADD ALL CUSTOM ROUTES ABOVE THE CATCH-ALL "*" ROUTE */}
          <Route path="*" element={<NotFound />} />
        </Routes>
      </BrowserRouter>
    </TooltipProvider>
  </QueryClientProvider>
);

export default App;
